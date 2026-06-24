// @vitest-environment node
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { decodeJwt, SignJWT } from "jose";
import type { NextRequest } from "next/server";
import {
  createSession,
  getSession,
  deleteSession,
  verifySession,
} from "@/lib/auth";

const { mockCookieStore, resetMockCookieStore } = vi.hoisted(() => {
  let stored: { name: string; value: string } | undefined;

  const mockCookieStore = {
    set: vi.fn((name: string, value: string) => {
      stored = { name, value };
    }),
    get: vi.fn((name: string) =>
      stored && stored.name === name ? { ...stored } : undefined
    ),
    delete: vi.fn(() => {
      stored = undefined;
    }),
  };

  return {
    mockCookieStore,
    resetMockCookieStore: () => {
      stored = undefined;
    },
  };
});

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(() => mockCookieStore),
}));

function createMockRequest(token?: string): NextRequest {
  return {
    cookies: {
      get: () => (token !== undefined ? { value: token } : undefined),
    },
  } as unknown as NextRequest;
}

// Mirrors auth.ts's fallback secret (used when JWT_SECRET is unset, as in tests)
// so we can forge tokens that exercise expiry/signature failure paths directly.
const DEV_SECRET = new TextEncoder().encode("development-secret-key");

async function signToken(
  payload: Record<string, unknown>,
  options: { secret?: Uint8Array; expiresIn?: string } = {}
) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(options.expiresIn ?? "7d")
    .setIssuedAt()
    .sign(options.secret ?? DEV_SECRET);
}

describe("auth", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.clearAllMocks();
    resetMockCookieStore();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  describe("createSession", () => {
    test("sets a signed JWT cookie with a 7-day expiry", async () => {
      await createSession("user-1", "user@example.com");

      expect(mockCookieStore.set).toHaveBeenCalledTimes(1);
      const [name, token, options] = mockCookieStore.set.mock.calls[0];

      expect(name).toBe("auth-token");
      expect(typeof token).toBe("string");
      expect(token.split(".")).toHaveLength(3); // header.payload.signature

      expect(options).toMatchObject({
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      });

      const daysUntilExpiry =
        (options.expires.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
      expect(daysUntilExpiry).toBeGreaterThan(6.9);
      expect(daysUntilExpiry).toBeLessThan(7.1);
    });

    test("marks the cookie secure only in production", async () => {
      process.env.NODE_ENV = "production";
      await createSession("user-1", "user@example.com");
      expect(mockCookieStore.set.mock.calls[0][2].secure).toBe(true);

      mockCookieStore.set.mockClear();

      process.env.NODE_ENV = "development";
      await createSession("user-1", "user@example.com");
      expect(mockCookieStore.set.mock.calls[0][2].secure).toBe(false);
    });

    test("encodes the given userId and email into the JWT payload", async () => {
      await createSession("user-42", "person@example.com");

      const token = mockCookieStore.set.mock.calls[0][1];
      const payload = decodeJwt(token);

      expect(payload.userId).toBe("user-42");
      expect(payload.email).toBe("person@example.com");
    });

    test("sets standard exp/iat claims matching the cookie expiry", async () => {
      await createSession("user-1", "user@example.com");

      const [, token, options] = mockCookieStore.set.mock.calls[0];
      const payload = decodeJwt(token);

      expect(payload.iat).toBeTypeOf("number");
      expect(payload.exp).toBeTypeOf("number");
      expect(payload.exp! - payload.iat!).toBeCloseTo(7 * 24 * 60 * 60, -1);

      // exp claim (seconds) should line up with the cookie's expires Date,
      // within the second-level truncation of the JWT exp claim
      expect(
        Math.abs(payload.exp! * 1000 - options.expires.getTime())
      ).toBeLessThan(2000);
    });

    test("produces an independent token per call, scoped to its own arguments", async () => {
      await createSession("user-1", "first@example.com");
      const firstToken = mockCookieStore.set.mock.calls[0][1];

      mockCookieStore.set.mockClear();

      await createSession("user-2", "second@example.com");
      const secondToken = mockCookieStore.set.mock.calls[0][1];

      expect(firstToken).not.toBe(secondToken);
      expect(decodeJwt(firstToken).userId).toBe("user-1");
      expect(decodeJwt(secondToken).userId).toBe("user-2");
    });
  });

  describe("getSession", () => {
    test("returns null when no cookie is set", async () => {
      const session = await getSession();
      expect(session).toBeNull();
    });

    test("reads the cookie under the auth-token name", async () => {
      await createSession("user-1", "user@example.com");
      await getSession();

      expect(mockCookieStore.get).toHaveBeenCalledWith("auth-token");
    });

    test("returns the decoded payload for a valid session cookie", async () => {
      await createSession("user-1", "user@example.com");

      const session = await getSession();

      expect(session).not.toBeNull();
      expect(session?.userId).toBe("user-1");
      expect(session?.email).toBe("user@example.com");
    });

    test("returns the full payload including expiresAt", async () => {
      await createSession("user-1", "user@example.com");

      const session = await getSession();

      expect(session).toHaveProperty("expiresAt");
      expect(session?.expiresAt).toBeDefined();
    });

    test("returns null for a malformed token", async () => {
      mockCookieStore.set("auth-token", "not-a-valid-jwt");

      const session = await getSession();

      expect(session).toBeNull();
    });

    test("returns null for a token signed with the wrong secret", async () => {
      const tampered = await signToken(
        { userId: "user-1", email: "user@example.com" },
        { secret: new TextEncoder().encode("not-the-real-secret") }
      );
      mockCookieStore.set("auth-token", tampered);

      const session = await getSession();

      expect(session).toBeNull();
    });

    test("returns null for an expired token", async () => {
      const expired = await signToken(
        { userId: "user-1", email: "user@example.com" },
        { expiresIn: "-10s" }
      );
      mockCookieStore.set("auth-token", expired);

      const session = await getSession();

      expect(session).toBeNull();
    });
  });

  describe("deleteSession", () => {
    test("removes the auth cookie so the session no longer resolves", async () => {
      await createSession("user-1", "user@example.com");
      await deleteSession();

      expect(mockCookieStore.delete).toHaveBeenCalledWith("auth-token");
      expect(await getSession()).toBeNull();
    });
  });

  describe("verifySession", () => {
    test("returns null when the request has no auth cookie", async () => {
      const session = await verifySession(createMockRequest(undefined));
      expect(session).toBeNull();
    });

    test("returns the decoded payload for a request with a valid token", async () => {
      await createSession("user-2", "another@example.com");
      const token = mockCookieStore.set.mock.calls[0][1];

      const session = await verifySession(createMockRequest(token));

      expect(session).not.toBeNull();
      expect(session?.userId).toBe("user-2");
      expect(session?.email).toBe("another@example.com");
    });

    test("returns null for an invalid or tampered token", async () => {
      const session = await verifySession(
        createMockRequest("invalid.token.value")
      );
      expect(session).toBeNull();
    });
  });
});
