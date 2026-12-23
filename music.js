const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { PassThrough, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, InteractionContextType } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  entersState,
  StreamType,
  AudioPlayerStatus,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const ffmpeg = process.env.FFMPEG_PATH || require('ffmpeg-static');

const AUDIUS = 'https://api.audius.co/v1';
const APP_NAME = 'RoShacks';
const GREEN = 0x5fb65a;
const MAX_QUEUE = 50;
const IDLE_MS = 5 * 60 * 1000;
const EMPTY_MS = 60 * 1000;

const sessions = new Map();

const escapeText = (text) => String(text).replace(/([\\*_~`|[\]()>#])/g, '\\$1').slice(0, 200);

function time(seconds) {
  if (!seconds) return '';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const end = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${end}` : `${m}:${end}`;
}

function describe(track) {
  const title = track.link ? `[${escapeText(track.title)}](${track.link})` : escapeText(track.title);
  return `**${title}**${track.artist ? ` by ${escapeText(track.artist)}` : ''}${track.duration ? ` (${time(track.duration)})` : ''}`;
}

async function searchAudius(query) {
  const res = await fetch(`${AUDIUS}/tracks/search?query=${encodeURIComponent(query)}&app_name=${APP_NAME}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Audius returned ${res.status}`);
  const { data } = await res.json();
  const found = (data || []).find((t) => t.is_streamable !== false && !t.is_stream_gated && t.access?.stream !== false);
  if (!found) return null;

  return {
    title: found.title,
    artist: found.user?.name,
    duration: found.duration,
    link: found.permalink ? encodeURI(`https://audius.co${found.permalink}`).replace(/\)/g, '%29') : null,
    url: `${AUDIUS}/tracks/${encodeURIComponent(found.id)}/stream?app_name=${APP_NAME}`,
  };
}

function openStream(track) {
  const output = new PassThrough();
  const abort = new AbortController();
  let child = null;
  let tempFile = null;

  async function start() {
    const res = await fetch(track.url, { signal: abort.signal });
    if (!res.ok) throw new Error(`Download failed with status ${res.status}`);
    const body = Readable.fromWeb(res.body);

    if (track.upload) {
      tempFile = path.join(os.tmpdir(), `roshacks-${randomUUID()}`);
      await pipeline(body, fs.createWriteStream(tempFile), { signal: abort.signal });
    }

    child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', 'file,pipe',
      '-format_whitelist', 'mp3,ogg,wav,flac,mov,matroska,aac',
      '-i', tempFile || 'pipe:0',
      '-vn', '-ar', '48000', '-ac', '2', '-c:a', 'libopus', '-b:a', '96k', '-f', 'ogg', 'pipe:1',
    ]);
    child.stderr.on('data', (data) => console.error('WARNING: ffmpeg:', data.toString().trim()));
    child.on('error', (error) => {
      console.error('WARNING: Could not start ffmpeg:', error.message);
      output.end();
    });
    child.on('close', cleanUp);
    child.stdin.on('error', () => {});
    child.stdout.pipe(output);

    if (tempFile) child.stdin.end();
    else await pipeline(body, child.stdin, { signal: abort.signal });
  }

  function cleanUp() {
    if (tempFile) fs.rm(tempFile, { force: true }, () => {});
  }

  start().catch((error) => {
    if (!abort.signal.aborted) console.error('WARNING: Could not load song:', error.message);
    if (child) return;
    cleanUp();
    output.end();
  });

  return {
    output,
    kill() {
      abort.abort();
      if (child) child.kill('SIGKILL');
      output.destroy();
    },
  };
}

function leave(session) {
  if (sessions.get(session.guildId) !== session) return;
  sessions.delete(session.guildId);
  session.queue = [];
  clearTimeout(session.idleTimer);
  clearTimeout(session.emptyTimer);
  session.player.stop(true);
  if (session.stream) session.stream.kill();
  if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) session.connection.destroy();
}

function say(session, content) {
  session.textChannel.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
}

function playNext(session) {
  if (session.stream) session.stream.kill();
  session.stream = null;
  session.current = session.queue.shift() || null;
  clearTimeout(session.idleTimer);

  if (!session.current) {
    session.idleTimer = setTimeout(() => leave(session), IDLE_MS);
    return;
  }

  session.stream = openStream(session.current);
  session.resource = createAudioResource(session.stream.output, { inputType: StreamType.OggOpus });
  session.player.play(session.resource);
}

function createSession(interaction, channel) {
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  const player = createAudioPlayer();
  const session = {
    guildId: channel.guild.id,
    connection,
    player,
    textChannel: interaction.channel,
    queue: [],
    current: null,
    stream: null,
    resource: null,
    idleTimer: null,
    emptyTimer: null,
    skipped: false,
  };
  sessions.set(session.guildId, session);
  connection.subscribe(player);

  player.on('error', (error) => console.error('WARNING: Player error:', error.message));

  player.on('stateChange', (before, after) => {
    if (after.status !== AudioPlayerStatus.Idle || before.status === AudioPlayerStatus.Idle) return;
    if (sessions.get(session.guildId) !== session) return;
    if (session.current && !session.skipped && !(before.resource?.playbackDuration > 0)) {
      say(session, `Couldn't play ${describe(session.current)}, so I moved on.`);
    }
    session.skipped = false;
    playNext(session);
    if (session.current) say(session, `Now playing ${describe(session.current)}`);
  });

  connection.on('error', (error) => console.error('WARNING: Voice connection error:', error.message));

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      leave(session);
    }
  });

  return session;
}

const simple = (name, description) =>
  new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);

const commands = [
  simple('play', 'Play a song in your voice channel')
    .addStringOption((option) =>
      option.setName('song').setDescription('Song or artist to search for on Audius').setMaxLength(200).setRequired(false)
    )
    .addAttachmentOption((option) =>
      option.setName('file').setDescription('Or upload an audio file').setRequired(false)
    ),
  simple('skip', 'Skip the current song'),
  simple('pause', 'Pause the music'),
  simple('resume', 'Carry on playing'),
  simple('stop', 'Stop the music and clear the queue'),
  simple('queue', 'See what is playing and what is next'),
  simple('disconnect', 'Make the bot leave the voice channel'),
].map((command) => command.toJSON());

async function play(interaction, channel) {
  const song = interaction.options.getString('song');
  const file = interaction.options.getAttachment('file');
  const { guild } = interaction;

  if (!song && !file) {
    return interaction.reply({ content: 'Type a `song` to search for, or upload a `file`.', ephemeral: true });
  }
  if (file && !/^audio\//.test(file.contentType || '')) {
    return interaction.reply({ content: "That isn't an audio file. MP3, OGG, WAV, FLAC and M4A all work.", ephemeral: true });
  }
  const missing = channel.permissionsFor(guild.members.me).missing([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.Connect,
    PermissionFlagsBits.Speak,
  ]);
  if (missing.length) {
    return interaction.reply({ content: `I'm missing permissions in ${channel}: ${missing.join(', ')}`, ephemeral: true });
  }

  await interaction.deferReply();

  let track;
  try {
    track = file ? { title: file.title || file.name, url: file.url, duration: file.duration, upload: true } : await searchAudius(song);
  } catch (error) {
    console.error('WARNING: Song search failed:', error.message);
    return interaction.editReply("The song search isn't responding. Try again in a minute.");
  }
  if (!track) {
    return interaction.editReply("I couldn't find that on Audius. Try another name, or upload the song as a `file`.");
  }

  const session = sessions.get(guild.id) || createSession(interaction, channel);
  try {
    await entersState(session.connection, VoiceConnectionStatus.Ready, 20000);
  } catch {
    leave(session);
    return interaction.editReply("I couldn't join the voice channel. Try again.");
  }
  if (session.queue.length >= MAX_QUEUE) {
    return interaction.editReply(`The queue is full (${MAX_QUEUE} songs).`);
  }

  session.textChannel = interaction.channel;
  session.queue.push(track);
  if (session.current) {
    return interaction.editReply({ content: `Added ${describe(track)} to the queue at number ${session.queue.length}.`, allowedMentions: { parse: [] } });
  }
  playNext(session);
  return interaction.editReply({ content: `Now playing ${describe(track)}`, allowedMentions: { parse: [] } });
}

async function handleCommand(interaction) {
  const { commandName, guild, member } = interaction;
  const session = sessions.get(guild.id);

  if (commandName === 'queue') {
    if (!session || !session.current) return interaction.reply({ content: 'Nothing is playing.', ephemeral: true });
    const upcoming = session.queue.slice(0, 10).map((t, i) => `${i + 1}. ${describe(t)}`);
    if (session.queue.length > 10) upcoming.push(`and ${session.queue.length - 10} more`);
    const embed = new EmbedBuilder()
      .setColor(GREEN)
      .setTitle('Queue')
      .setDescription(`Now playing: ${describe(session.current)}\n\n${upcoming.join('\n') || 'Nothing up next.'}`.slice(0, 4096));
    return interaction.reply({ embeds: [embed] });
  }

  const channel = member.voice.channel;
  if (!channel) return interaction.reply({ content: 'Join a voice channel first.', ephemeral: true });
  if (session && session.connection.joinConfig.channelId !== channel.id) {
    return interaction.reply({ content: `I'm already in <#${session.connection.joinConfig.channelId}>. Join me there.`, ephemeral: true });
  }

  if (commandName === 'play') return play(interaction, channel);

  if (!session) return interaction.reply({ content: "I'm not in a voice channel.", ephemeral: true });

  if (commandName === 'disconnect') {
    leave(session);
    return interaction.reply('Left the voice channel.');
  }

  if (!session.current) return interaction.reply({ content: 'Nothing is playing.', ephemeral: true });

  if (commandName === 'skip') {
    const skipped = session.current;
    session.skipped = true;
    await interaction.reply({ content: `Skipped ${describe(skipped)}`, allowedMentions: { parse: [] } });
    if (session.current === skipped) session.player.stop(true);
    return;
  }
  if (commandName === 'pause') {
    session.player.pause();
    return interaction.reply('Paused. Use `/resume` to carry on.');
  }
  if (commandName === 'resume') {
    session.player.unpause();
    return interaction.reply('Playing again.');
  }
  if (commandName === 'stop') {
    session.queue = [];
    session.skipped = true;
    session.player.stop(true);
    return interaction.reply('Stopped the music and cleared the queue.');
  }
}

function handleVoiceState(before, after) {
  const session = sessions.get(after.guild.id);
  if (!session) return;
  const channel = after.guild.channels.cache.get(session.connection.joinConfig.channelId);
  const listeners = channel ? channel.members.filter((m) => !m.user.bot).size : 0;

  if (listeners > 0) {
    clearTimeout(session.emptyTimer);
    session.emptyTimer = null;
  } else if (!session.emptyTimer) {
    session.emptyTimer = setTimeout(() => leave(session), EMPTY_MS);
  }
}

module.exports = { commands, handleCommand, handleVoiceState, openStream, searchAudius, describe };
