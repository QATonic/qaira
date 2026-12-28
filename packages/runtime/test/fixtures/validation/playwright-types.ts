// A deliberately small, typed consumer dependency. Production has no substitute types.
export const declarations = `
interface Locator { click(): Promise<void>; first(): Locator; nth(index: number): Locator; }
interface Page {
  goto(url: string): Promise<void>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByLabel(text: string): Locator;
  locator(selector: string): Locator;
  waitForTimeout(ms: number): Promise<void>;
}
interface Request { get(url: string): Promise<{ status(): number }>; }
interface Matchers {
  toBe(value: unknown): void;
  toBeVisible(): Promise<void>;
  toHaveAttribute(name: string, value?: string | RegExp): Promise<void>;
  toHaveText(text: string | RegExp): Promise<void>;
  toHaveURL(url: string | RegExp): Promise<void>;
  toBeTruthy(): void;
  toBeDefined(): void;
  not: Matchers;
  resolves: Matchers;
}
interface Expect {
  (value: unknown): Matchers;
  soft(value: unknown): Matchers;
  poll(callback: () => unknown): Matchers;
}
interface Test {
  (title: string, body: (args: { page: Page; request: Request }) => unknown): void;
  only: Test; skip: Test & ((condition: boolean, description?: string) => void);
  fixme: Test; fail: Test; describe: Test;
  step<T>(title: string, body: () => Promise<T> | T): Promise<T>;
}
export declare const test: Test;
export declare const expect: Expect;
`;
