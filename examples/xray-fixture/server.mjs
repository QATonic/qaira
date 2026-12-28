// A tiny toggleable app for demonstrating xray's `backend_divergence`.
//
// Serves one HTML page with a "Load cart" button. Clicking it fetches
// /api/cart and renders the item count. The KEY trick: the page ALWAYS renders
// a friendly cart view even when /api/cart fails — so the UI test passes while
// the backend is broken. That's exactly the blind spot xray closes.
//
// Toggle the backend's behaviour with the XRAY_DEMO_MODE env var:
//   healthy        → 200 {"items":[{...},{...}]}      (baseline)
//   error          → 500                              (ERROR_RESPONSE)
//   schema-change  → 200 but {"data":[...]} not {"items":[...]} (SCHEMA_CHANGED)
//
// Run: `node server.mjs` (listens on PORT, default 879).

import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 879);
const MODE = process.env.XRAY_DEMO_MODE ?? 'healthy';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>xray demo</title></head>
<body>
  <h1>Cart</h1>
  <button id="load" data-testid="load-cart">Load cart</button>
  <p id="status" data-testid="cart-status">idle</p>
  <script>
    document.getElementById('load').addEventListener('click', async () => {
      try {
        const res = await fetch('/api/cart');
        const data = await res.json().catch(() => ({}));
        const items = data.items ?? data.data ?? [];
        // The UI degrades GRACEFULLY: even on a 500 it shows a cart, so the
        // visible state is "fine" and a UI-only test still passes.
        document.getElementById('status').textContent =
          'Cart ready (' + items.length + ' items)';
      } catch {
        document.getElementById('status').textContent = 'Cart ready (0 items)';
      }
    });
  </script>
</body></html>`;

function cartResponse(res) {
  if (MODE === 'error') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'cart service unavailable' }));
    return;
  }
  if (MODE === 'schema-change') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 1 }, { id: 2 }] })); // 'data' not 'items'
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      items: [
        { id: 1, name: 'Backpack' },
        { id: 2, name: 'Bike light' },
      ],
    }),
  );
}

const server = createServer((req, res) => {
  if (req.url === '/api/cart') return cartResponse(res);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(PAGE);
});

server.listen(PORT, () => {
  process.stdout.write(`xray-demo listening on http://localhost:${PORT} (mode=${MODE})\n`);
});
