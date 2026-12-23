const fs = require('fs');
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
} = require('discord.js');

const COUNTING_FILE = './counting.json';
const GREEN = 0x5fb65a;
const COUNTS_PER_SAVE = 50;
const MAX_SAVES = 3;

let games = {};
if (fs.existsSync(COUNTING_FILE)) {
  games = JSON.parse(fs.readFileSync(COUNTING_FILE, 'utf8'));
}

function save() {
  fs.writeFileSync(COUNTING_FILE, JSON.stringify(games, null, 2));
}

const catchingUp = new Set();
const waiting = {};

function calculate(text) {
  const input = text.replace(/\s+/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/\*\*/g, '^');
  if (!input || input.length > 100) return null;
  let i = 0;

  function sum() {
    let value = product();
    while (input[i] === '+' || input[i] === '-') {
      value = input[i++] === '+' ? value + product() : value - product();
    }
    return value;
  }

  function product() {
    let value = sign();
    while (input[i] === '*' || input[i] === '/') {
      value = input[i++] === '*' ? value * sign() : value / sign();
    }
    return value;
  }

  function sign() {
    if (input[i] === '-') {
      i++;
      return -sign();
    }
    return power();
  }

  function power() {
    const base = number();
    if (input[i] !== '^') return base;
    i++;
    return base ** sign();
  }

  function number() {
    if (input[i] === '(') {
      i++;
      const value = sum();
      if (input[i++] !== ')') throw new Error('Missing bracket');
      return value;
    }
    const match = input.slice(i).match(/^(\d+(\.\d+)?|\.\d+)/);
    if (!match) throw new Error('Expected a number');
    i += match[0].length;
    return Number(match[0]);
  }

  try {
    const value = sum();
    if (i !== input.length || !Number.isFinite(value)) return null;
    return Number(value.toPrecision(12));
  } catch {
    return null;
  }
}

function readCount(content) {
  const text = content.trim().replace(/(\d),(?=\d{3}(\D|$))/g, '$1');
  if (!/^[\d\s+\-*/^().×÷]+$/.test(text) || !/\d/.test(text)) return null;
  const value = calculate(text);
  return Number.isInteger(value) ? value : null;
}

function player(game, id) {
  if (!game.users[id]) game.users[id] = { correct: 0, wrong: 0, saves: 1 };
  return game.users[id];
}

function takeTurn(game, userId, value) {
  const user = player(game, userId);
  const next = game.count + 1;

  if (value === next && userId !== game.lastUser) {
    game.count = next;
    game.lastUser = userId;
    user.correct++;
    if (user.correct % COUNTS_PER_SAVE === 0) user.saves = Math.min(MAX_SAVES, user.saves + 1);
    const record = next > game.best;
    if (record) game.best = next;
    return { ok: true, record };
  }

  const reason = userId === game.lastUser ? "You can't count twice in a row." : `The next number was **${next}**.`;
  user.wrong++;

  if (user.saves > 0) {
    user.saves--;
    return { ok: false, reason, saved: 'user', left: user.saves, next };
  }
  if (game.saves > 0) {
    game.saves--;
    return { ok: false, reason, saved: 'server', left: game.saves, next };
  }

  const reached = game.count;
  game.count = 0;
  game.lastUser = null;
  return { ok: false, reason, saved: null, reached };
}

async function countMessage(message) {
  const game = games[message.guild.id];
  if (!game || message.channel.id !== game.channel) return;
  if (game.lastSeen && BigInt(message.id) <= BigInt(game.lastSeen)) return;

  const value = readCount(message.content);
  if (value === null) return;

  game.lastSeen = message.id;
  const result = takeTurn(game, message.author.id, value);
  if (result.ok) game.lastMessage = message.id;
  save();

  try {
    if (result.ok) {
      await message.react(game.count % 100 === 0 ? '💯' : result.record ? '☑️' : '✅');
      return;
    }

    await message.react(result.saved ? '⚠️' : '❌').catch(() => {});
    let text;
    if (result.saved === 'user') {
      text = `${result.reason} You used one of your saves and have **${result.left}** left. The next number is still **${result.next}**.`;
    } else if (result.saved === 'server') {
      text = `${result.reason} You had no saves, so a server save was used (**${result.left}** left). The next number is still **${result.next}**.`;
    } else {
      text = `${result.reason} ${message.author} ruined it at **${result.reached}**! Start again from **1**.`;
    }
    await message.reply({ content: text, allowedMentions: { users: [message.author.id], repliedUser: true } });
  } catch (error) {
    console.error('WARNING: Counting reply failed:', error.message);
  }
}

async function handleMessage(message) {
  if (catchingUp.has(message.guild.id)) {
    (waiting[message.guild.id] ||= []).push(message);
    return;
  }
  await countMessage(message);
}

async function handleDelete(message) {
  const game = games[message.guildId];
  if (!game || message.id !== game.lastMessage) return;

  try {
    const channel = await message.client.channels.fetch(game.channel);
    await channel.send({
      content: `<@${game.lastUser}> deleted their count of **${game.count}**. The next number is **${game.count + 1}**.`,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('WARNING: Failed to post deleted count:', error.message);
  }
}

async function catchUp(client) {
  const active = Object.entries(games).filter(([, game]) => game.channel && game.lastSeen);
  for (const [guildId] of active) catchingUp.add(guildId);

  for (const [guildId, game] of active) {

    try {
      const channel = await client.channels.fetch(game.channel);
      let after = game.lastSeen;
      while (true) {
        const page = [...(await channel.messages.fetch({ after, limit: 100, cache: false })).values()].reverse();
        for (const message of page) {
          if (!message.author.bot) await countMessage(message);
        }
        if (page.length < 100) break;
        after = page[page.length - 1].id;
      }
    } catch (error) {
      console.error('WARNING: Could not read missed counts:', error.message);
    }

    while (waiting[guildId] && waiting[guildId].length) {
      await countMessage(waiting[guildId].shift());
    }
    catchingUp.delete(guildId);
  }
}

const commands = [
  new SlashCommandBuilder()
    .setName('set-channel')
    .setDescription('Choose the counting channel')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Where people count (leave empty to turn counting off)')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('current')
        .setDescription('The number you are on now, to carry on from the old bot')
        .setMinValue(0)
        .setMaxValue(1000000000)
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('best')
        .setDescription('Your high score from the old bot')
        .setMinValue(0)
        .setMaxValue(1000000000)
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild),

  new SlashCommandBuilder()
    .setName('count')
    .setDescription('See the current count, high score and saves')
    .setContexts(InteractionContextType.Guild),

  new SlashCommandBuilder()
    .setName('count-leaderboard')
    .setDescription('See who has counted the most')
    .setContexts(InteractionContextType.Guild),

  new SlashCommandBuilder()
    .setName('donate-saves')
    .setDescription('Give one of your saves to the server')
    .setContexts(InteractionContextType.Guild),

  new SlashCommandBuilder()
    .setName('calc')
    .setDescription('Work out a sum')
    .addStringOption((option) =>
      option.setName('sum').setDescription('For example (5 + 3) * 2').setMaxLength(100).setRequired(true)
    )
    .setContexts(InteractionContextType.Guild),
].map((command) => command.toJSON());

async function handleCommand(interaction) {
  const { commandName, guild, user } = interaction;
  const game = games[guild.id];

  if (commandName === 'calc') {
    const sum = interaction.options.getString('sum');
    const value = calculate(sum);
    return interaction.reply({
      content: value === null ? "I couldn't work that out. Use numbers with + - * / ^ and brackets." : `\`${sum.replace(/`/g, '')}\` = **${value}**`,
      ephemeral: value === null,
      allowedMentions: { parse: [] },
    });
  }

  if (commandName === 'set-channel') {
    const channel = interaction.options.getChannel('channel');

    if (!channel) {
      if (game) {
        game.channel = null;
        game.lastSeen = null;
        save();
      }
      return interaction.reply({ content: 'Counting is turned off. Scores are kept if you turn it back on.', ephemeral: true });
    }

    const missing = channel.permissionsFor(guild.members.me).missing([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.AddReactions,
      PermissionFlagsBits.ReadMessageHistory,
    ]);
    if (missing.length) {
      return interaction.reply({ content: `I'm missing permissions in ${channel}: ${missing.join(', ')}`, ephemeral: true });
    }

    const current = interaction.options.getInteger('current');
    const best = interaction.options.getInteger('best');
    const updated = game || { count: 0, best: 0, saves: 0, lastUser: null, lastMessage: null, users: {} };
    updated.channel = channel.id;
    updated.lastSeen = interaction.id;
    if (current !== null) {
      updated.count = current;
      updated.lastUser = null;
      updated.lastMessage = null;
    }
    updated.best = Math.max(best ?? updated.best, updated.count);
    games[guild.id] = updated;
    save();

    return interaction.reply({ content: `Counting is on in ${channel}. The next number is **${updated.count + 1}**.`, ephemeral: true });
  }

  if (!game || !game.channel) {
    return interaction.reply({ content: "Counting isn't set up yet. Someone with Manage Server can use `/set-channel`.", ephemeral: true });
  }

  if (commandName === 'count') {
    const me = player(game, user.id);
    const embed = new EmbedBuilder()
      .setColor(GREEN)
      .setTitle('Counting')
      .addFields(
        { name: 'Current count', value: `${game.count}`, inline: true },
        { name: 'High score', value: `${game.best}`, inline: true },
        { name: 'Server saves', value: `${game.saves}`, inline: true },
        { name: 'Your counts', value: `${me.correct} right, ${me.wrong} wrong`, inline: true },
        { name: 'Your saves', value: `${me.saves}/${MAX_SAVES}`, inline: true }
      )
      .setFooter({ text: `You earn a save every ${COUNTS_PER_SAVE} correct counts` });
    return interaction.reply({ embeds: [embed] });
  }

  if (commandName === 'count-leaderboard') {
    const top = Object.entries(game.users)
      .filter(([, u]) => u.correct > 0)
      .sort((a, b) => b[1].correct - a[1].correct)
      .slice(0, 10);
    const embed = new EmbedBuilder()
      .setColor(GREEN)
      .setTitle('Top counters')
      .setDescription(top.map(([id, u], i) => `**${i + 1}.** <@${id}>: ${u.correct}`).join('\n') || 'Nobody has counted yet.');
    return interaction.reply({ embeds: [embed] });
  }

  if (commandName === 'donate-saves') {
    const me = player(game, user.id);
    if (me.saves < 1) {
      return interaction.reply({ content: "You don't have any saves to donate.", ephemeral: true });
    }
    me.saves--;
    game.saves++;
    save();
    return interaction.reply({ content: `${user} donated a save! The server now has **${game.saves}**.`, allowedMentions: { parse: [] } });
  }
}

module.exports = { commands, handleCommand, handleMessage, handleDelete, catchUp, calculate, readCount, takeTurn, games };
