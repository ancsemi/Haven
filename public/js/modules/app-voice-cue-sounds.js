// Settings > Sounds: the sound and volume for muting and unmuting your
// microphone, picked like the other notification sounds (built-in tones or
// uploads from the Sound Manager). Picking one plays it.

export default {

_setupVoiceCueSounds() {
  const n = this.notifications;
  const volume = document.getElementById('notif-cue-volume');
  if (volume) {
    volume.value = Math.round((n.cueVolume ?? n.volume) * 100);
    volume.addEventListener('input', () => n.setCueVolume(volume.value / 100));
    // Let go of the slider to hear the new level.
    volume.addEventListener('change', () => n.play('mute', { preview: true }));
  }
  for (const [id, event] of [['notif-mute-sound', 'mute'], ['notif-unmute-sound', 'unmute']]) {
    const select = document.getElementById(id);
    if (!select) continue;
    select.value = n.sounds[event];
    select.addEventListener('change', () => {
      n.setSound(event, select.value);
      n.play(event, { preview: true });
    });
  }
},

};
