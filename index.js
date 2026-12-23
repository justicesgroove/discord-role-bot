require('dotenv').config();
const fs = require('fs');
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  REST,
  Routes,
} = require('discord.js');
const counting = require('./counting');
const music = require('./music');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const CONFIG_FILE = './config.json';
let watchedChannels = {};
if (fs.existsSync(CONFIG_FILE)) {
  watchedChannels = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(watchedChannels, null, 2));
}

const HR_FILE = './hr.json';
let hrCategories = {};
if (fs.existsSync(HR_FILE)) {
  hrCategories = JSON.parse(fs.readFileSync(HR_FILE, 'utf8'));
}

function saveHr() {
  fs.writeFileSync(HR_FILE, JSON.stringify(hrCategories, null, 2));
}

const APPLICATION_TITLE = 'Staff Application';

const applicationFields = [
  'Roblox Username:',
  'Discord Username:',
  'Experience (or resume link):',
  'What position are you interested in?',
  'Why are you interested in this position?',
  'Why should we choose you over other applicants?',
  'Notes/Concerns/Questions:',
].join('\n');

function applicationEmbed() {
  return new EmbedBuilder()
    .setColor(0x5fb65a)
    .setTitle(APPLICATION_TITLE)
    .setDescription(
      'Thanks for your interest in joining the **RoShacks** team! Copy the format below, fill it out, and send it back in this ticket.\n\n' +
        '```\n' + applicationFields + '\n```\n' +
        "Applications that don't follow the format may be denied. Once you've sent it, a member of our **Human Resources** team will review it and get back to you as soon as possible."
    );
}

const formSent = new Set();

function wantsToApply(text) {
  const msg = text.toLowerCase();

  if (/\b(not|don'?t|dont|won'?t|isn'?t|never)\b[^.!?]{0,20}\b(apply|applying|application)\b/.test(msg)) {
    return false;
  }

  if (/\b(status|update|accepted|denied|results?|already)\b/.test(msg) && /\bappl/.test(msg)) {
    return false;
  }

  return (
    /\b(apply|applying|application|applicant)\b/.test(msg) ||
    /\binterested in (a|an|the|any)?\s*(position|job|role|spot)\b/.test(msg) ||
    /\b(are you|you guys|y'?all) hiring\b/.test(msg) ||
    /\b(want|wanna|want to|like to) (work here|work for you|join the team|join staff|be staff)\b/.test(msg)
  );
}

async function handleHrTicket(message) {
  const categoryId = hrCategories[message.guild.id];
  if (!categoryId || message.channel.parentId !== categoryId) return;
  if (formSent.has(message.channel.id)) return;
  if (!wantsToApply(message.content)) return;

  formSent.add(message.channel.id);

  try {
    const recent = await message.channel.messages.fetch({ limit: 50 });

    const welcome = [...recent.values()]
      .reverse()
      .find((m) => m.author.bot && m.author.id !== client.user.id && m.mentions.users.size > 0);
    const opener = welcome ? welcome.mentions.users.first() : null;

    if (opener) {
      if (message.author.id !== opener.id) {
        formSent.delete(message.channel.id);
        return;
      }
    } else if (message.member && message.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
      formSent.delete(message.channel.id);
      return;
    }

    const alreadyPosted = recent.some(
      (m) => m.author.id === client.user.id && m.embeds.some((e) => e.title === APPLICATION_TITLE)
    );
    if (!alreadyPosted) {
      await message.reply({ embeds: [applicationEmbed()] });
    }
  } catch (error) {
    formSent.delete(message.channel.id);
    console.error(`WARNING: Failed to send application format in ${message.channel.name}:`, error);
  }
}

const commands = [
  new SlashCommandBuilder()
    .setName('enable')
    .setDescription('Award a role when a user posts in a specific channel')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('The channel to watch')
        .setRequired(true)
    )
    .addRoleOption((option) =>
      option
        .setName('role')
        .setDescription('The role to award')
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName('disable')
    .setDescription('Stop watching a channel for role rewards')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('The channel to stop watching')
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName('hrtickets')
    .setDescription('Post the application format in HR tickets when someone wants to apply')
    .addChannelOption((option) =>
      option
        .setName('category')
        .setDescription('The category HR tickets open in (leave empty to turn this off)')
        .addChannelTypes(ChannelType.GuildCategory)
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName('send')
    .setDescription('Send a message made in the embed builder or Discohook')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Where to send it')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('json')
        .setDescription('The JSON from the embed builder or Discohook')
        .setRequired(false)
    )
    .addAttachmentOption((option) =>
      option
        .setName('file')
        .setDescription('A .json file instead, for long messages')
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('edit')
        .setDescription('Link or ID of one of my messages to edit instead of sending a new one')
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
]
  .map((command) => command.toJSON())
  .concat(counting.commands, music.commands);

function parseMessageJson(raw) {
  let data = JSON.parse(raw);

  if (data && Array.isArray(data.messages)) data = data.messages[0];
  if (Array.isArray(data)) data = data[0];
  if (data && data.data) data = data.data;

  if (!data || typeof data !== 'object') {
    throw new Error("That doesn't look like a message.");
  }

  const payload = {};
  if (typeof data.content === 'string' && data.content.trim()) {
    payload.content = data.content;
  }
  if (Array.isArray(data.embeds) && data.embeds.length) {
    payload.embeds = data.embeds.slice(0, 10);
  }

  if (!payload.content && !payload.embeds) {
    throw new Error('The message is empty. Add some text or an embed first.');
  }

  return payload;
}

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}!`);
  const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);

  try {
    await rest.put(Routes.applicationCommands(client.user.id), {
      body: commands,
    });
    console.log('Slash commands registered successfully.');
  } catch (error) {
    console.error('Error registering commands:', error);
  }
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  for (const feature of [counting, music]) {
    if (!feature.commands.some((command) => command.name === interaction.commandName)) continue;
    try {
      await feature.handleCommand(interaction);
    } catch (error) {
      console.error(`WARNING: /${interaction.commandName} failed:`, error);
      const content = 'Something went wrong. Try again in a minute.';
      const reply = interaction.deferred ? interaction.editReply(content) : interaction.reply({ content, ephemeral: true });
      await reply.catch(() => {});
    }
    return;
  }

  if (interaction.commandName === 'enable') {
    const channel = interaction.options.getChannel('channel');
    const role = interaction.options.getRole('role');

    if (role.position >= interaction.guild.members.me.roles.highest.position) {
      return interaction.reply({
        content: `WARNING: I cannot assign **${role.name}** because it is higher than or equal to my highest role. Move my role above it in Server Settings!`,
        ephemeral: true,
      });
    }

    watchedChannels[channel.id] = role.id;
    saveConfig();

    await interaction.reply({
      content: `Enabled! Anyone who sends a message, photo, or GIF in ${channel} will receive the **${role.name}** role.`,
      ephemeral: true,
    });
  }

  if (interaction.commandName === 'disable') {
    const channel = interaction.options.getChannel('channel');

    if (watchedChannels[channel.id]) {
      delete watchedChannels[channel.id];
      saveConfig();
      await interaction.reply({
        content: `Disabled role rewards for ${channel}.`,
        ephemeral: true,
      });
    } else {
      await interaction.reply({
        content: `${channel} is not currently being watched.`,
        ephemeral: true,
      });
    }
  }

  if (interaction.commandName === 'hrtickets') {
    const category = interaction.options.getChannel('category');

    if (!category) {
      delete hrCategories[interaction.guild.id];
      saveHr();
      return interaction.reply({
        content: 'Turned off the application format for HR tickets.',
        ephemeral: true,
      });
    }

    hrCategories[interaction.guild.id] = category.id;
    saveHr();

    await interaction.reply({
      content: `Done. When someone says they want to apply in a ticket under **${category.name}**, I'll send the application format.`,
      ephemeral: true,
    });
  }

  if (interaction.commandName === 'send') {
    const channel = interaction.options.getChannel('channel');
    const json = interaction.options.getString('json');
    const file = interaction.options.getAttachment('file');
    const edit = interaction.options.getString('edit');

    await interaction.deferReply({ ephemeral: true });

    try {
      let raw = json;
      if (file) {
        const res = await fetch(file.url);
        raw = await res.text();
      }
      if (!raw) {
        return interaction.editReply('Paste the JSON into `json` or upload it as `file`.');
      }

      const payload = parseMessageJson(raw);
      payload.allowedMentions = { parse: ['everyone', 'roles', 'users'] };

      if (edit) {
        const messageId = edit.trim().split('/').pop();
        const existing = await channel.messages.fetch(messageId);
        if (existing.author.id !== client.user.id) {
          return interaction.editReply("I can only edit messages I sent.");
        }
        await existing.edit({ content: payload.content || null, embeds: payload.embeds || [] });
        return interaction.editReply(`Edited ${existing.url}`);
      }

      const sent = await channel.send(payload);
      await interaction.editReply(`Sent! ${sent.url}`);
    } catch (error) {
      console.error('WARNING: /send failed:', error);
      const reason = error instanceof SyntaxError ? "That JSON isn't valid, try copying it again." : error.message;
      await interaction.editReply(`Couldn't send that. ${reason}`);
    }
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  counting.handleMessage(message).catch((error) => console.error('WARNING: Counting failed:', error));

  await handleHrTicket(message);

  const roleId = watchedChannels[message.channel.id];
  if (!roleId) return;

  try {
    const member = message.member;
    if (member && !member.roles.cache.has(roleId)) {
      await member.roles.add(roleId);
    }
  } catch (error) {
    console.error(`WARNING: Failed to assign role in ${message.channel.name}:`, error);
  }
});

client.on('messageDelete', (message) => counting.handleDelete(message));

client.on('voiceStateUpdate', music.handleVoiceState);

client.on('channelDelete', (channel) => {
  formSent.delete(channel.id);
});

async function sendHeartbeat() {
  if (!process.env.HEARTBEAT_URL) return;
  if (!client.isReady()) return;

  try {
    const res = await fetch(process.env.HEARTBEAT_URL);
    if (!res.ok) console.error(`WARNING: Heartbeat ping failed with status ${res.status}`);
  } catch (error) {
    console.error('WARNING: Heartbeat ping failed:', error.message);
  }
}

client.once('clientReady', () => {
  counting.catchUp(client);
  sendHeartbeat();
  setInterval(sendHeartbeat, 60 * 1000);
});

client.login(process.env.TOKEN);
