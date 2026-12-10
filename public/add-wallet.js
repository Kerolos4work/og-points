const parts = window.location.pathname.split('/').filter(Boolean);
const attendeeId = parts[parts.length - 1] || '';
const params = new URLSearchParams(window.location.search);
const token = params.get('token') || '';
const query = `token=${encodeURIComponent(token)}`;
const encodedId = encodeURIComponent(attendeeId);

const apple = document.getElementById('add-apple');
const google = document.getElementById('add-google');
const note = document.getElementById('wallet-note');

if (!attendeeId || !token) {
  if (apple) { apple.removeAttribute('href'); apple.setAttribute('aria-disabled', 'true'); apple.classList.add('button-disabled'); }
  if (google) { google.removeAttribute('href'); google.setAttribute('aria-disabled', 'true'); google.classList.add('button-disabled'); }
  if (note) note.textContent = 'This wallet link is incomplete. Ask the organizer for a new QR code.';
} else {
  if (apple) apple.href = `/wallet/${encodedId}/apple?${query}`;
  if (google) google.href = `/wallet/${encodedId}/google?${query}`;
}
