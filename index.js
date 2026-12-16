require('dotenv').config();
const fs = require('fs');
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
} = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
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
].map((command) => command.toJSON());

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
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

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

client.login(process.env.TOKEN);
