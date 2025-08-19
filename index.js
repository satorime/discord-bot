import 'dotenv/config';
import {
	Client,
	GatewayIntentBits,
	SlashCommandBuilder,
	ChannelType,
	PermissionFlagsBits,
	ModalBuilder,
	TextInputBuilder,
	TextInputStyle,
	ActionRowBuilder,
	ChannelSelectMenuBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder
} from 'discord.js';

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

// In-memory store of scheduled jobs: jobId -> job
const scheduledJobs = new Map();
const wizardStates = new Map(); // userId -> { title, content, timeStr, intervalMinutes, count, channelId, imageUrl }

const sbCommand = new SlashCommandBuilder()
	.setName('sb')
	.setDescription('Scheduler bot commands')
	.addSubcommand((sub) =>
		sub
			.setName('schedule')
			.setDescription('Schedule a repeating message in a channel')
			.addChannelOption((option) =>
				option
					.setName('channel')
					.setDescription('Target text channel')
					.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
					.setRequired(true)
			)
			.addStringOption((option) =>
				option.setName('message').setDescription('Message to send').setRequired(true)
			)
			.addStringOption((option) =>
				option
					.setName('start')
					.setDescription('Start time MM/DD HH:mm (server time)')
					.setRequired(true)
			)
			.addStringOption((option) =>
				option
					.setName('interval')
					.setDescription('Interval like 1d, 2h30m, 45m')
					.setRequired(true)
			)
			.addIntegerOption((option) =>
				option
					.setName('count')
					.setDescription('How many times to send the message')
					.setMinValue(1)
					.setRequired(true)
			)
	)
	.addSubcommand((sub) =>
		sub.setName('wizard').setDescription('Interactive wizard to schedule with title and image')
	)
	.addSubcommand((sub) =>
		sub
			.setName('list')
			.setDescription('List scheduled jobs in this server')
	)
	.addSubcommand((sub) =>
		sub
			.setName('cancel')
			.setDescription('Cancel a scheduled job by its id')
			.addStringOption((option) =>
				option.setName('job_id').setDescription('Job ID to cancel').setRequired(true)
			)
	);

const commands = [sbCommand.toJSON()];

function userHasSchedulePermission(member) {
	return (
		member.permissions.has(PermissionFlagsBits.ManageGuild) ||
		member.permissions.has(PermissionFlagsBits.ManageMessages)
	);
}

function generateJobId() {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function computeNextRunDateFromTimeString(timeStr) {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(timeStr.trim());
	if (!match) return null;
	const hours = parseInt(match[1], 10);
	const minutes = parseInt(match[2], 10);
	const now = new Date();
	const next = new Date();
	next.setHours(hours, minutes, 0, 0);
	if (next <= now) {
		next.setDate(next.getDate() + 1);
	}
	return next;
}

function computeFirstRunFromMonthDayTimeString(input) {
	// Format: MM/DD HH:mm in server local time
	const match = /^(\d{1,2})\/(\d{1,2})\s+([01]?\d|2[0-3]):([0-5]\d)$/.exec(input.trim());
	if (!match) return null;
	const month = parseInt(match[1], 10);
	const day = parseInt(match[2], 10);
	const hour = parseInt(match[3], 10);
	const minute = parseInt(match[4], 10);
	const now = new Date();
	const candidate = new Date(now.getFullYear(), month - 1, day, hour, minute, 0, 0);
	// Validate that the date did not overflow
	if (
		candidate.getMonth() !== month - 1 ||
		candidate.getDate() !== day ||
		candidate.getHours() !== hour ||
		candidate.getMinutes() !== minute
	) {
		return null;
	}
	if (candidate <= now) {
		candidate.setFullYear(candidate.getFullYear() + 1);
	}
	return candidate;
}

function parseIntervalToMinutes(input) {
	if (!input || typeof input !== 'string') return null;
	const trimmed = input.trim().toLowerCase();
	const pattern = /(\d+)\s*([smhdw])/g;
	let match;
	let totalMinutes = 0;
	let consumed = '';
	while ((match = pattern.exec(trimmed)) !== null) {
		const value = parseInt(match[1], 10);
		const unit = match[2];
		consumed += match[0].replace(/\s+/g, '');
		switch (unit) {
			case 's':
				totalMinutes += Math.ceil(value / 60);
				break;
			case 'm':
				totalMinutes += value;
				break;
			case 'h':
				totalMinutes += value * 60;
				break;
			case 'd':
				totalMinutes += value * 60 * 24;
				break;
			case 'w':
				totalMinutes += value * 60 * 24 * 7;
				break;
		}
	}
	if (totalMinutes <= 0) return null;
	const compact = trimmed.replace(/\s+/g, '');
	if (consumed.length !== compact.length) return null;
	return totalMinutes;
}

async function scheduleJob({
	jobId,
	guildId,
	channel,
	createdByUserId,
	title,
	messageContent,
	imageUrl,
	intervalMinutes,
	intervalLabel,
	count,
	firstRunAt
}) {
	let remaining = count;
	const job = {
		id: jobId,
		guildId,
		channelId: channel.id,
		createdByUserId,
		title,
		messageContent,
		imageUrl: imageUrl || null,
		intervalMinutes,
		intervalLabel: intervalLabel || `${intervalMinutes}m`,
		remaining,
		timeoutHandle: null,
		intervalHandle: null,
		nextRunAt: firstRunAt
	};

	const sendEmbed = async () => {
		try {
			const embed = new EmbedBuilder().setDescription(messageContent);
			if (title && title.trim().length > 0) {
				embed.setTitle(title);
			}
			if (imageUrl) embed.setImage(imageUrl);
			await channel.send({ embeds: [embed] });
			remaining -= 1;
			job.remaining = remaining;
			if (remaining <= 0) {
				clearInterval(job.intervalHandle);
				scheduledJobs.delete(jobId);
				return;
			}
			job.nextRunAt = new Date(Date.now() + intervalMinutes * 60 * 1000);
		} catch (error) {
			console.error('Failed to send scheduled message (wizard):', error);
		}
	};

	const delayMs = Math.max(0, firstRunAt.getTime() - Date.now());
	job.timeoutHandle = setTimeout(async () => {
		await sendEmbed();
		if (remaining > 0) {
			job.intervalHandle = setInterval(sendEmbed, intervalMinutes * 60 * 1000);
		}
	}, delayMs);

	scheduledJobs.set(jobId, job);
	return job;
}

client.once('ready', async () => {
	console.log(`Logged in as ${client.user.tag}`);
	// Register commands for all guilds for fast availability
	for (const guild of client.guilds.cache.values()) {
		try {
			await guild.commands.set(commands);
			console.log(`Registered commands in guild: ${guild.name}`);
		} catch (error) {
			console.error(`Failed to register commands in guild ${guild.id}:`, error);
		}
	}
});

client.on('guildCreate', async (guild) => {
	try {
		await guild.commands.set(commands);
		console.log(`Registered commands in new guild: ${guild.name}`);
	} catch (error) {
		console.error(`Failed to register commands in new guild ${guild.id}:`, error);
	}
});

client.on('interactionCreate', async (interaction) => {
	if (interaction.isChatInputCommand()) {
		const { commandName } = interaction;

		if (commandName === 'sb' && interaction.options.getSubcommand() === 'schedule') {
		if (!userHasSchedulePermission(interaction.member)) {
			await interaction.reply({
				content: 'You need Manage Guild or Manage Messages permission to use this command.',
				ephemeral: true
			});
			return;
		}

		const channel = interaction.options.getChannel('channel', true);
		const messageContent = interaction.options.getString('message', true);
		// Change: support start datetime and flexible interval
		const startStr = interaction.options.getString('start');
		const intervalStr = interaction.options.getString('interval');
		const count = interaction.options.getInteger('count', true);

		if (!channel || !channel.isTextBased() || channel.type === ChannelType.DM) {
			await interaction.reply({ content: 'Please choose a text channel in this server.', ephemeral: true });
			return;
		}

		let firstRunAt = null;
		let intervalMinutes = null;
		let intervalLabel = null;
		if (startStr && intervalStr) {
			firstRunAt = computeFirstRunFromMonthDayTimeString(startStr);
			intervalMinutes = parseIntervalToMinutes(intervalStr);
			intervalLabel = intervalStr;
			if (!firstRunAt || !intervalMinutes) {
				await interaction.reply({ content: 'Invalid start (MM/DD HH:mm) or interval (e.g., 1d, 2h30m, 45m).', ephemeral: true });
				return;
			}
		} else {
			await interaction.reply({ content: 'Please provide start and interval options.', ephemeral: true });
			return;
		}

		const jobId = generateJobId();
		const job = await scheduleJob({
			jobId,
			guildId: interaction.guildId,
			channel,
			createdByUserId: interaction.user.id,
			title: '',
			messageContent,
			imageUrl: null,
			intervalMinutes,
			intervalLabel,
			count,
			firstRunAt
		});

		await interaction.reply({
			content: `Scheduled in <#${channel.id}> starting ${firstRunAt.toLocaleString()} then every ${intervalLabel}, ${count} time(s). Job ID: ${job.id}`,
			ephemeral: true
		});
		} else if (commandName === 'sb' && interaction.options.getSubcommand() === 'wizard') {
			if (!userHasSchedulePermission(interaction.member)) {
				await interaction.reply({
					content: 'You need Manage Guild or Manage Messages permission to use this command.',
					ephemeral: true
				});
				return;
			}

			const modal = new ModalBuilder().setCustomId('scheduleModal').setTitle('Create Scheduled Message');
			const titleInput = new TextInputBuilder()
				.setCustomId('title')
				.setLabel('Title')
				.setStyle(TextInputStyle.Short)
				.setRequired(true)
				.setMaxLength(256);
			const contentInput = new TextInputBuilder()
				.setCustomId('content')
				.setLabel('Content')
				.setStyle(TextInputStyle.Paragraph)
				.setRequired(true);
			const timeInput = new TextInputBuilder()
				.setCustomId('time')
				.setLabel('Start (MM/DD HH:mm)')
				.setPlaceholder('e.g., 12/25 14:30')
				.setStyle(TextInputStyle.Short)
				.setRequired(true);
			const intervalInput = new TextInputBuilder()
				.setCustomId('interval')
				.setLabel('Interval (e.g., 1d, 2h30m, 45m)')
				.setStyle(TextInputStyle.Short)
				.setRequired(true);
			const countInput = new TextInputBuilder()
				.setCustomId('count')
				.setLabel('How many times to send')
				.setStyle(TextInputStyle.Short)
				.setRequired(true);

			modal.addComponents(
				new ActionRowBuilder().addComponents(titleInput),
				new ActionRowBuilder().addComponents(contentInput),
				new ActionRowBuilder().addComponents(timeInput),
				new ActionRowBuilder().addComponents(intervalInput),
				new ActionRowBuilder().addComponents(countInput)
			);

			await interaction.showModal(modal);
		} else if (commandName === 'sb' && interaction.options.getSubcommand() === 'cancel') {
		if (!userHasSchedulePermission(interaction.member)) {
			await interaction.reply({
				content: 'You need Manage Guild or Manage Messages permission to use this command.',
				ephemeral: true
			});
			return;
		}

		const jobId = interaction.options.getString('job_id', true);
		const job = scheduledJobs.get(jobId);
		if (!job || job.guildId !== interaction.guildId) {
			await interaction.reply({ content: 'No such job found for this server.', ephemeral: true });
			return;
		}

		clearInterval(job.intervalHandle);
		scheduledJobs.delete(jobId);
		await interaction.reply({ content: `Cancelled job ${jobId}.`, ephemeral: true });
		} else if (commandName === 'sb' && interaction.options.getSubcommand() === 'list') {
		const jobs = Array.from(scheduledJobs.values()).filter((j) => j.guildId === interaction.guildId);
		if (jobs.length === 0) {
			await interaction.reply({ content: 'No scheduled jobs in this server.', ephemeral: true });
			return;
		}
		const lines = jobs.map((j) => {
			const next = j.nextRunAt ? j.nextRunAt.toLocaleString() : 'pending';
			return `ID: ${j.id} | Channel: <#${j.channelId}> | Every ${j.intervalLabel} | Remaining: ${j.remaining} | Next: ${next}`;
		});
		await interaction.reply({ content: lines.join('\n'), ephemeral: true });
		}
		return;
	}

	// Modal submission handler for the wizard
	if (interaction.isModalSubmit() && interaction.customId === 'scheduleModal') {
		const title = interaction.fields.getTextInputValue('title');
		const content = interaction.fields.getTextInputValue('content');
		const timeStr = interaction.fields.getTextInputValue('time');
		const intervalStr = interaction.fields.getTextInputValue('interval');
		const countStr = interaction.fields.getTextInputValue('count');

		const firstRunAt = computeFirstRunFromMonthDayTimeString(timeStr);
		const intervalMinutes = parseIntervalToMinutes(intervalStr);
		const count = Number.parseInt(countStr, 10);

		if (!firstRunAt || !Number.isFinite(intervalMinutes) || intervalMinutes < 1 || !Number.isFinite(count) || count < 1) {
			await interaction.reply({
				content:
					'Invalid input. Use start like MM/DD HH:mm and interval like 1d, 2h30m, 45m; count >= 1. Run /sb wizard again.',
				ephemeral: true
			});
			return;
		}

		wizardStates.set(interaction.user.id, {
			title,
			content,
			timeStr,
			intervalMinutes,
			intervalLabel: intervalStr,
			count,
			channelId: null,
			imageUrl: null
		});


		const channelSelect = new ActionRowBuilder().addComponents(
			new ChannelSelectMenuBuilder()
				.setCustomId('selectChannel')
				.setPlaceholder('Select a text channel')
				.setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
		);

		await interaction.reply({
			content: 'Select the channel to receive the scheduled message:',
			components: [channelSelect],
			ephemeral: true
		});
		return;
	}

	// Channel select handler
	if (interaction.isChannelSelectMenu() && interaction.customId === 'selectChannel') {
		const state = wizardStates.get(interaction.user.id);
		if (!state) {
			await interaction.reply({ content: 'Wizard state not found. Run /schedulewizard again.', ephemeral: true });
			return;
		}
		const selectedChannelId = interaction.values[0];
		state.channelId = selectedChannelId;
		wizardStates.set(interaction.user.id, state);

		const skipRow = new ActionRowBuilder().addComponents(
			new ButtonBuilder().setCustomId('skipImage').setLabel('Skip image').setStyle(ButtonStyle.Secondary)
		);

		await interaction.update({
			content:
				'Optional: Upload an image in this channel within 60s to attach to the scheduled message, or click "Skip image".',
			components: [skipRow]
		});

		// Collect next message with an image from this user in the same channel (timeout 60s)
		const originChannel = interaction.channel;
		if (originChannel && originChannel.isTextBased()) {
			const collector = originChannel.createMessageCollector({
				filter: (m) => m.author.id === interaction.user.id && m.attachments.size > 0,
				time: 60_000,
				max: 1
			});

			state.collector = collector;
			state.finalized = false;
			wizardStates.set(interaction.user.id, state);

			collector.on('collect', async (msg) => {
				const attachment = msg.attachments.find((a) => (a.contentType || '').startsWith('image/')) || msg.attachments.first();
				if (attachment) {
					state.imageUrl = attachment.url;
				}
			});

			collector.on('end', async () => {
				if (state.finalized) return;
				state.finalized = true;
				wizardStates.set(interaction.user.id, state);
				await finalizeWizard(interaction, state);
			});
		} else {
			await finalizeWizard(interaction, state);
		}
		return;
	}

	// Skip image button
	if (interaction.isButton() && interaction.customId === 'skipImage') {
		const state = wizardStates.get(interaction.user.id);
		if (!state) {
			await interaction.reply({ content: 'Wizard state not found. Run /schedulewizard again.', ephemeral: true });
			return;
		}
		await interaction.update({ content: 'Creating schedule without image...', components: [] });
		if (state.collector && !state.finalized) {
			state.finalized = true;
			try { state.collector.stop(); } catch {}
		}
		await finalizeWizard(interaction, state);
		return;
	}
});

async function finalizeWizard(interaction, state) {
	try {
		const channel = await interaction.guild.channels.fetch(state.channelId);
		if (!channel || !channel.isTextBased()) {
			await interaction.followUp({ content: 'Invalid channel. Run /schedulewizard again.', ephemeral: true });
			wizardStates.delete(interaction.user.id);
			return;
		}

		const firstRunAt = computeFirstRunFromMonthDayTimeString(state.timeStr);
		if (!firstRunAt) {
			await interaction.followUp({ content: 'Invalid time. Run /schedulewizard again.', ephemeral: true });
			wizardStates.delete(interaction.user.id);
			return;
		}

		const jobId = generateJobId();
		const job = await scheduleJob({
			jobId,
			guildId: interaction.guildId,
			channel,
			createdByUserId: interaction.user.id,
			title: state.title,
			messageContent: state.content,
			imageUrl: state.imageUrl,
			intervalMinutes: state.intervalMinutes,
			intervalLabel: state.intervalLabel,
			count: state.count,
			firstRunAt
		});

		wizardStates.delete(interaction.user.id);

		await interaction.followUp({
			content:
				`Scheduled "${job.title}" in <#${job.channelId}> starting ${firstRunAt.toLocaleString()} then every ${job.intervalLabel}. Count: ${job.remaining}. Job ID: ${job.id}`,
			ephemeral: true
		});
	} catch (error) {
		console.error('Failed to finalize wizard:', error);
		try {
			await interaction.followUp({ content: 'Failed to create schedule. Try again.', ephemeral: true });
		} catch {}
		wizardStates.delete(interaction.user.id);
	}
}

const token = process.env.DISCORD_TOKEN;
if (!token) {
	console.error('Missing DISCORD_TOKEN in environment. Create a .env file with DISCORD_TOKEN=your_token');
	process.exit(1);
}

client.login(token);

