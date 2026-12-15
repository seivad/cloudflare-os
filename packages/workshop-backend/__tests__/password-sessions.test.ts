import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  PASSWORD_FAILURES_FORGOTTEN_MS, PASSWORD_FIRST_WAIT_MS, PASSWORD_FREE_FAILURES,
  PASSWORD_MAX_WAIT_MS, SESSION_IDLE_MS,
} from "../src/user";
import type { UserDurableObject } from "../src/user";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type UserInternals = UserDurableObject & {
  storage: {
    sessions: {
      list(): Iterable<{ tokenId: string; expiresAt?: Date; idle?: true }>;
      get(tokenId: string): { tokenId: string; created: Date; expiresAt?: Date; idle?: true } | undefined;
      put(record: unknown): void;
    };
    passwordThrottle: { get(): { failures: number; lastAt: number; retryAt: number } };
  };
};

const hash = (text: string) => new TextEncoder().encode(text.padEnd(32, "."));
const right = hash("right");
let counter = 0;

/** A new password account, and the secret of its first session. */
async function account() {
  const name = `pw${++counter}`;
  const user = env.TEST_USER.getByName(name);
  const secret = await user.createAccount(name, name, right);
  expect(secret).toBeTypeOf("string");
  return { user, secret: secret! };
}

/**
 * What a call on a Durable Object's stub threw, or undefined if it returned. Awaited in the object
 * itself: a rejection that crosses the stub is also reported to the test runner as unhandled.
 */
function thrown<T>(
    user: DurableObjectStub<UserDurableObject>,
    call: (instance: UserDurableObject) => Promise<T>): Promise<string | undefined> {
  return runInDurableObject(user, async (instance: UserDurableObject) => {
    try {
      await call(instance);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  });
}

const sessions = (user: DurableObjectStub<UserDurableObject>) =>
  runInDurableObject(user, (instance: UserInternals) => Array.from(instance.storage.sessions.list()));

describe("wrong passwords", () => {
  it("cost nothing up to the free count, then make every attempt wait, the right one included", async () => {
    const { user } = await account();
    for (let i = 0; i < PASSWORD_FREE_FAILURES - 1; i++) {
      expect(await user.login(hash(`wrong${i}`))).toBeNull();
    }
    // Still free: the right password signs in and clears the count.
    expect(await user.login(right)).toBeTypeOf("string");
    const cleared = await runInDurableObject(user,
        (instance: UserInternals) => instance.storage.passwordThrottle.get());
    expect(cleared).toEqual({ failures: 0, lastAt: 0, retryAt: 0 });

    for (let i = 0; i < PASSWORD_FREE_FAILURES; i++) {
      expect(await user.login(hash(`wrong${i}`))).toBeNull();
    }
    // As for a wrong password or a name nobody has: the answer does not say the account exists.
    expect(await user.login(right)).toBeNull();
    expect(await user.login(hash("wrong"))).toBeNull();
    expect(await thrown(user, instance => instance.changePassword(right, hash("new"))))
        .toMatch(/^Too many wrong passwords\. Try again in \d+ seconds\.$/);
    // A refused attempt is not tested, so it is not counted either.
    const held = await runInDurableObject(user,
        (instance: UserInternals) => instance.storage.passwordThrottle.get());
    expect(held.failures).toBe(PASSWORD_FREE_FAILURES);
  });

  it("are counted one by one when many are tried at once", async () => {
    const { user } = await account();
    const tries = PASSWORD_FREE_FAILURES * 4;
    // Inside the object, so that the attempts interleave at its awaits rather than queue at its door.
    await runInDurableObject(user, (instance: UserDurableObject) =>
        Promise.all(Array.from({ length: tries }, (_, i) => instance.login(hash(`guess${i}`)))));
    const { failures, retryAt } = await runInDurableObject(user,
        (instance: UserInternals) => instance.storage.passwordThrottle.get());
    // The free ones were tested and counted; every attempt after them met the wait untested.
    expect(failures).toBe(PASSWORD_FREE_FAILURES);
    expect(retryAt).toBeGreaterThan(Date.now());
  });

  it("wait twice as long with each further one, up to the longest wait, and are forgotten in time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { user } = await account();
      let now = Date.now();
      vi.setSystemTime(now);
      for (let i = 0; i < PASSWORD_FREE_FAILURES; i++) await user.login(hash("wrong"));
      const waits: number[] = [];
      for (let i = 0; i < 8; i++) {
        const { retryAt } = await runInDurableObject(user,
            (instance: UserInternals) => instance.storage.passwordThrottle.get());
        waits.push(retryAt - now);
        now = retryAt;
        vi.setSystemTime(now);
        expect(await user.login(hash("wrong"))).toBeNull();
      }
      expect(waits.slice(0, 3)).toEqual(
          [PASSWORD_FIRST_WAIT_MS, PASSWORD_FIRST_WAIT_MS * 2, PASSWORD_FIRST_WAIT_MS * 4]);
      expect(waits.at(-1)).toBe(PASSWORD_MAX_WAIT_MS);
      expect(Math.max(...waits)).toBe(PASSWORD_MAX_WAIT_MS);

      // The right password after the wait signs in.
      vi.setSystemTime(now + PASSWORD_MAX_WAIT_MS);
      expect(await user.login(right)).toBeTypeOf("string");

      // Wrong ones long ago do not count towards a wait now.
      for (let i = 0; i < PASSWORD_FREE_FAILURES - 1; i++) await user.login(hash("wrong"));
      vi.setSystemTime(Date.now() + PASSWORD_FAILURES_FORGOTTEN_MS + 1);
      expect(await user.login(hash("wrong"))).toBeNull();
      expect(await user.login(right)).toBeTypeOf("string");
    } finally {
      vi.useRealTimers();
    }
  });

  it("are counted for changePassword's old password as well", async () => {
    const { user, secret } = await account();
    const tokenId = await user.authenticate(secret);
    for (let i = 0; i < PASSWORD_FREE_FAILURES; i++) {
      expect(await thrown(user, instance => instance.changePassword(hash("wrong"), hash("new"), tokenId)))
          .toBe("Incorrect password.");
    }
    expect(await thrown(user, instance => instance.changePassword(right, hash("new"), tokenId)))
        .toMatch(/Too many wrong passwords/);
    expect(await user.login(right)).toBeNull();
  });

  it("write nothing for an account that has no password", async () => {
    const user = env.TEST_USER.getByName(`nobody${++counter}`);
    for (let i = 0; i < PASSWORD_FREE_FAILURES + 2; i++) {
      expect(await user.login(hash("wrong"))).toBeNull();
    }
    const throttle = await runInDurableObject(user,
        (instance: UserInternals) => instance.storage.passwordThrottle.get());
    expect(throttle).toEqual({ failures: 0, lastAt: 0, retryAt: 0 });
  });
});

describe("browser sessions", () => {
  it("end when revoked, leaving the account's others", async () => {
    const { user, secret } = await account();
    const second = (await user.login(right))!;
    const firstId = await user.authenticate(secret);
    const secondId = await user.authenticate(second);
    expect(firstId).not.toBe(secondId);

    await user.revokeSession(firstId);
    expect(await thrown(user, instance => instance.authenticate(secret))).toBe("invalid session token");
    expect(await user.authenticate(second)).toBe(secondId);
    // Revoking again, or an id that names nothing, is not an error.
    await user.revokeSession(firstId);
    await user.revokeSession("00");
  });

  it("all end on a password change but the one that made it", async () => {
    const { user, secret } = await account();
    const other = (await user.login(right))!;
    const keep = await user.authenticate(secret);
    await user.changePassword(right, hash("new"), keep);
    expect((await sessions(user)).map(session => session.tokenId)).toEqual([keep]);
    expect(await thrown(user, instance => instance.authenticate(other))).toBe("invalid session token");
    expect(await user.authenticate(secret)).toBe(keep);
    expect(await user.login(right)).toBeNull();
    expect(await user.login(hash("new"))).toBeTypeOf("string");
  });

  it("expire after going unused, and last while used", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { user, secret } = await account();
      const start = Date.now();
      vi.setSystemTime(start);
      const tokenId = await user.authenticate(secret);
      const first = (await sessions(user)).find(session => session.tokenId === tokenId)!;
      expect(first.idle).toBe(true);
      const firstExpiry = first.expiresAt!.getTime();
      expect(Math.abs(firstExpiry - (start + SESSION_IDLE_MS))).toBeLessThan(60_000);

      // Used early in its life, its expiry does not move: authenticating writes nothing.
      vi.setSystemTime(start + SESSION_IDLE_MS / 4);
      await user.authenticate(secret);
      expect((await sessions(user))[0].expiresAt!.getTime()).toBe(firstExpiry);

      // Used past half way, it moves forward a whole lifetime.
      const later = start + SESSION_IDLE_MS * 3 / 4;
      vi.setSystemTime(later);
      await user.authenticate(secret);
      expect((await sessions(user))[0].expiresAt!.getTime()).toBe(later + SESSION_IDLE_MS);

      // Unused for a lifetime, it is gone.
      vi.setSystemTime(later + SESSION_IDLE_MS + 1);
      expect(await thrown(user, instance => instance.authenticate(secret))).toBe("invalid session token");
      expect(await sessions(user)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("made before sessions expired get an expiry the next time they are used", async () => {
    const { user, secret } = await account();
    const tokenId = await user.authenticate(secret);
    await runInDurableObject(user, (instance: UserInternals) => {
      const { created } = instance.storage.sessions.get(tokenId)!;
      instance.storage.sessions.put({ tokenId, created });
    });
    expect((await sessions(user))[0].expiresAt).toBeUndefined();
    const before = Date.now();
    expect(await user.authenticate(secret)).toBe(tokenId);
    const [session] = await sessions(user);
    expect(session.idle).toBe(true);
    expect(session.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + SESSION_IDLE_MS);
  });
});
