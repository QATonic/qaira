// Signup wiring. Posts to /api/signup → on success, sends the user
// to /login.html with a hint message via sessionStorage.
const form = document.getElementById('signup-form');
const status = document.getElementById('status');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  status.className = '';
  status.textContent = 'Creating your account…';
  const fd = new FormData(form);
  const r = await fetch('/api/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }),
  });
  if (r.ok) {
    status.className = 'success';
    status.textContent = 'Account created — redirecting to sign-in…';
    setTimeout(() => (location.href = '/login.html'), 600);
    return;
  }
  const err = await r.json().catch(() => ({ error: 'signup failed' }));
  status.className = 'error';
  status.textContent = err.error;
});
