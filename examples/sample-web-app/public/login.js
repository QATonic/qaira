// Login page wiring. Posts to /api/login → redirects to /todos.html
// on success. Shows the server-side error message inline on failure.
const form = document.getElementById('login-form');
const status = document.getElementById('status');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  status.className = '';
  status.textContent = 'Signing in…';
  const fd = new FormData(form);
  const r = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }),
  });
  if (r.ok) {
    const body = await r.json();
    sessionStorage.setItem('qaira.email', body.email);
    location.href = '/todos.html';
    return;
  }
  const err = await r.json().catch(() => ({ error: 'login failed' }));
  status.className = 'error';
  status.textContent = err.error;
});
