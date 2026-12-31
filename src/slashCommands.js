'use strict';

// The slash commands every server has, for both backends. Each answers with
// the text to send ({ content, tts? }), or null when it needs an argument it
// did not get. undefined means the command is not one of these: a bot's
// command, or plain text. mayTts says whether the sender may use /tts.
function builtinSlash(cmd, arg, username, mayTts = false) {
  const commands = {
    shrug:     () => ({ content: `${arg ? arg + ' ' : ''}¯\\_(ツ)_/¯` }),
    tableflip: () => ({ content: `${arg ? arg + ' ' : ''}(╯°□°)╯︵ ┻━┻` }),
    unflip:    () => ({ content: `${arg ? arg + ' ' : ''}┬─┬ ノ( ゜-゜ノ)` }),
    lenny:     () => ({ content: `${arg ? arg + ' ' : ''}( ͡° ͜ʖ ͡°)` }),
    disapprove:() => ({ content: `${arg ? arg + ' ' : ''}ಠ_ಠ` }),
    bbs:       () => ({ content: `🕐 ${username} will be back soon` }),
    boobs:     () => ({ content: `( . Y . )` }),
    butt:      () => ({ content: `( . )( . )` }),
    brb:       () => ({ content: `⏳ ${username} will be right back` }),
    afk:       () => ({ content: `💤 ${username} is away from keyboard` }),
    me:        () => arg ? ({ content: `_${username} ${arg}_` }) : null,
    spoiler:   () => arg ? ({ content: `||${arg}||` }) : null,
    tts:       () => {
      if (!arg) return null;
      if (!mayTts) return { content: '_You do not have permission to use TTS._' };
      const ttsContent = arg.length > 500 ? arg.slice(0, 500) + '…' : arg;
      return { content: ttsContent, tts: true };
    },
    flip:      () => ({ content: `🪙 ${username} flipped a coin: **${Math.random() < 0.5 ? 'Heads' : 'Tails'}**!` }),
    roll:      () => {
      const m = (arg || '1d6').match(/^(\d{1,2})?d(\d{1,4})$/i);
      if (!m) return { content: `🎲 ${username} rolled: **${Math.floor(Math.random() * 6) + 1}**` };
      const count = Math.min(parseInt(m[1] || '1'), 20);
      const sides = Math.min(parseInt(m[2]), 1000);
      const rolls = Array.from({ length: count }, () => Math.floor(Math.random() * sides) + 1);
      const total = rolls.reduce((a, b) => a + b, 0);
      return { content: `🎲 ${username} rolled ${count}d${sides}: [${rolls.join(', ')}] = **${total}**` };
    },
    hug:       () => arg ? ({ content: `🤗 ${username} hugs ${arg}` }) : null,
    wave:      () => ({ content: `👋 ${username} waves${arg ? ' ' + arg : ''}` }),
  };
  return Object.hasOwn(commands, cmd) ? commands[cmd]() : undefined;
}

module.exports = { builtinSlash };
