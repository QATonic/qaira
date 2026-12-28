// Todos page wiring. Reads sessionStorage.qaira.email for the
// "logged-in user", lists existing todos, and lets the user add new
// ones. No real session — sample app, not production.
const email = sessionStorage.getItem('qaira.email');
if (!email) {
  location.href = '/login.html';
}

const userEmailEl = document.getElementById('user-email');
const list = document.getElementById('todo-list');
const status = document.getElementById('status');
const form = document.getElementById('todo-form');
const logoutBtn = document.getElementById('logout');

if (userEmailEl) userEmailEl.textContent = email ?? '';

async function refresh() {
  const r = await fetch(`/api/todos?email=${encodeURIComponent(email)}`);
  if (!r.ok) {
    status.className = 'error';
    status.textContent = 'Could not load todos.';
    return;
  }
  const body = await r.json();
  list.innerHTML = '';
  for (const t of body.todos) {
    const li = document.createElement('li');
    li.dataset['testid'] = `todo-item-${t.id}`;
    li.textContent = t.title;
    list.append(li);
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(form);
  status.className = '';
  status.textContent = 'Adding…';
  const r = await fetch(`/api/todos?email=${encodeURIComponent(email)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: fd.get('title') }),
  });
  if (r.ok) {
    status.className = 'success';
    status.textContent = 'Added.';
    form.reset();
    await refresh();
    return;
  }
  const err = await r.json().catch(() => ({ error: 'add failed' }));
  status.className = 'error';
  status.textContent = err.error;
});

logoutBtn?.addEventListener('click', () => {
  sessionStorage.removeItem('qaira.email');
  location.href = '/login.html';
});

refresh();
