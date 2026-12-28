/**
 * Defect 17: find the same-origin pages a suite's scenarios can reach.
 */
import { describe, expect, it } from 'vitest';
import { extractNavigationTargets, extractPathHints } from '../../../src/utils/page-links.js';

const ORIGIN = 'http://127.0.0.1:8765';

// examples/qa-review-demo/site/index.html: the dashboard is reachable only via an inline script.
const fixtureIndex = `<!doctype html><html><body>
<img src="logo.png">
<form id="login" onsubmit="return doLogin()">
  <input id="email" type="email"><button type="submit">Log in</button>
</form>
<script>
function doLogin(){
  if(e==='demo@acme.test' && p==='secret123'){ location.href='dashboard.html'; }
  return false;
}
</script></body></html>`;

describe('extractNavigationTargets', () => {
  it("finds the fixture's dashboard behind location.href in an inline script", () => {
    expect(extractNavigationTargets(fixtureIndex, `${ORIGIN}/index.html`)).toEqual([
      `${ORIGIN}/dashboard.html`,
    ]);
  });

  it('follows links, form actions and location assignments; resolves relative URLs', () => {
    const html = `
      <a href="/account">Account</a>
      <a href='orders/list.html?page=2#top'>Orders</a>
      <form action="/search" method="get"></form>
      <script>
        window.location = "/after-login";
        location.assign('/cart');
        location.replace(\`/checkout\`);
        document.location.href = '/help';
      </script>`;
    expect(extractNavigationTargets(html, `${ORIGIN}/shop/index.html`)).toEqual([
      `${ORIGIN}/account`,
      `${ORIGIN}/shop/orders/list.html?page=2`,
      `${ORIGIN}/search`,
      `${ORIGIN}/after-login`,
      `${ORIGIN}/cart`,
      `${ORIGIN}/checkout`,
      `${ORIGIN}/help`,
    ]);
  });

  it('ignores other origins, non-page schemes, fragments, the page itself and static assets', () => {
    const html = `
      <a href="https://example.com/x">x</a>
      <a href="mailto:a@b.test">m</a>
      <a href="javascript:void(0)">j</a>
      <a href="#section">f</a>
      <a href="index.html">self</a>
      <a href="/styles/site.css">c</a>
      <a href="/app.js">s</a>
      <a href="/logo.png">i</a>
      <a href="/report.pdf">p</a>
      <a href="/next">ok</a>`;
    expect(extractNavigationTargets(html, `${ORIGIN}/index.html`)).toEqual([`${ORIGIN}/next`]);
  });

  it('de-duplicates targets', () => {
    const html = `<a href="/a">1</a><a href="/a#x">2</a><a href="${ORIGIN}/a">3</a>`;
    expect(extractNavigationTargets(html, `${ORIGIN}/`)).toEqual([`${ORIGIN}/a`]);
  });
});

describe('extractPathHints', () => {
  it('finds same-origin pages a DesignSpec mentions', () => {
    const text = [
      'Login page at /index.html: a user signs in.',
      'Valid credentials go to the dashboard (dashboard.html), which greets the user.',
      `Then open ${ORIGIN}/settings and https://example.com/other.`,
    ].join('\n');
    expect(extractPathHints(text, ORIGIN)).toEqual([
      `${ORIGIN}/index.html`,
      `${ORIGIN}/dashboard.html`,
      `${ORIGIN}/settings`,
    ]);
  });

  it('returns nothing for an invalid base URL', () => {
    expect(extractPathHints('/index.html', 'not a url')).toEqual([]);
  });
});

// OpenAI live run (O8): an Angular app's navigation is buttons and links with
// routerLink, which grounding never followed (only the start page was seen).
describe('extractNavigationTargets — single-page-app router links', () => {
  it('follows routerLink, ng-reflect-router-link and data-href', () => {
    const html = [
      '<button routerlink="/products">Products</button>',
      '<a ng-reflect-router-link="/cart">Cart</a>',
      '<div data-href="/account">Account</div>',
      '<button routerlink="/item,1">bound array</button>',
    ].join('');
    expect(extractNavigationTargets(html, `${ORIGIN}/`)).toEqual([
      `${ORIGIN}/products`,
      `${ORIGIN}/cart`,
      `${ORIGIN}/account`,
    ]);
  });
});
