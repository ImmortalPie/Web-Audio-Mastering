/**
 * Transport Module
 * Playback state and transport UI helpers
 */

export const playerState = {
  isPlaying: false,
  isBypassed: false,
  isSeeking: false,
  startTime: 0,
  pauseTime: 0,
  seekUpdateInterval: null,
  seekTimeout: null
};

const playIcon = document.getElementById('playIcon');
const pauseIcon = document.getElementById('pauseIcon');

/**
 * Format seconds as MM:SS
 * @param {number} seconds - Time in seconds
 * @returns {string} Formatted time string
 */
export function formatTime(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Update play/pause icon visibility
 * @param {boolean} isPlaying - Whether audio is playing
 */
export function updatePlayPauseIcon(isPlaying) {
  if (playIcon && pauseIcon) {
    playIcon.style.display = isPlaying ? 'none' : 'flex';
    pauseIcon.style.display = isPlaying ? 'flex' : 'none';
  }
}
