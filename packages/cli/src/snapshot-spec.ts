/**
 * The visual snapshot spec format, as shown to users (defect 8). Kept free of
 * imports so the CLI entry point can put it in `--help` without loading the
 * runtime. A test checks the example against the VisualSnapshot schema.
 */

/** The smallest valid spec: one snapshot of one route at one viewport. */
export const SNAPSHOT_SPEC_EXAMPLE = {
  snapshots: [
    {
      id: 's1',
      name: 'login-page',
      route: '/index.html',
      setupSteps: [],
      viewports: ['desktop'],
      priority: 'P1',
    },
  ],
};

/** Help text appended to `qaira snapshot capture --help`. */
export const SNAPSHOT_SPEC_HELP = `
Spec file (--spec) format, JSON:
  { "snapshots": [ { "id": "s1", "name": "login-page", "route": "/index.html",
    "setupSteps": [], "viewports": ["desktop"], "priority": "P1" } ] }

  id          unique id for the snapshot
  name        baseline name; also what --feature matches
  route       path opened under app.baseUrl
  setupSteps  notes on how to reach the state ([] for none); capture does not
              run them, it screenshots the page as it loads at route
  viewports   names from visual.viewports in .qaira/config.yaml
              (default: desktop 1280x800, mobile 375x667)
  priority    P0 | P1 | P2 | P3
  optional    state (label), notes, excludeRegions (accepted, not yet applied)

Write a starter spec with: qaira snapshot init-spec [path]
`;

/** Help text appended to `qaira snapshot check --help`. */
export const SNAPSHOT_CHECK_HELP = `
Exit codes:
  0  no visual differences above the threshold
  1  regression(s) found (with --no-classify or no API key, every difference
     above the threshold counts as a regression)
  2  differences left for review; run \`qaira snapshot review\`
`;

/** A starter spec covering the app's home route at the given viewports. */
export function starterSpec(viewports: readonly string[]): {
  snapshots: Array<{
    id: string;
    name: string;
    route: string;
    setupSteps: string[];
    viewports: string[];
    priority: 'P1';
  }>;
} {
  return {
    snapshots: [
      {
        id: 's1',
        name: 'home',
        route: '/',
        setupSteps: [],
        viewports: [...viewports],
        priority: 'P1',
      },
    ],
  };
}
