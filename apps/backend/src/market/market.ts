/**
 * The marketplace (prompt 12): publishers, immutable versions, approval, signing, reviews and
 * install counts. Both the API and the website go through here, so the rules live in one place.
 * Its tables are the one part of the database everyone shares; packages and the signing key
 * live in file storage.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { DEFAULT_ARCHIVE_LIMITS } from '@synqroy/host/archive';
import { EXT_COMPAT_VERSION } from '@synqroy/host/config';
import { loadZip } from '@synqroy/host/intake';
import { compareSemVer, parseSemVer, type Manifest, type SemVer } from '@synqroy/protocol';
import { hashToken, secretToken } from '../auth.js';
import type { Blobs, Db, Row } from '../storage/index.js';
import { ApiError } from '../http.js';

export const MAX_PACKAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REVIEW = 1000;
const MAX_WAITING = 5;
const MAX_DOC = 20_000;
const RESERVED = 'synqroy';
const PUBLISHER_NAME = /^[a-z][a-z0-9-]{1,38}$/;

export interface Person {
  readonly userId: string;
  readonly isAdmin: boolean;
}

export type Status = 'pending' | 'approved' | 'rejected' | 'revoked';
export type Sort = 'relevance' | 'installs' | 'rating' | 'newest';

export interface Version {
  readonly id: string;
  readonly version: string;
  readonly status: Status;
  readonly sha256: string;
  readonly size: number;
  readonly manifest: Manifest;
  readonly signature: string | null;
  /** Why it was rejected or taken back. */
  readonly reason: string | null;
  readonly uploadedAt: number;
}

export interface Listing {
  readonly id: string;
  readonly name: string;
  readonly publisher: string;
  readonly description: string;
  readonly version: string;
  readonly categories: readonly string[];
  readonly installs: number;
  readonly rating: number | null;
  readonly reviews: number;
  readonly updatedAt: number;
  /** Absent when a published manifest does not say both. */
  readonly engines?: { readonly synqroy: string; readonly api: string };
}

export interface Review {
  readonly author: string;
  readonly stars: number;
  readonly text: string;
  readonly updatedAt: number;
  readonly mine: boolean;
  /** Names the review to an admin who removes it. */
  readonly key: string;
}

export interface Update {
  readonly id: string;
  /** Set when the installed version was taken back. */
  readonly revoked: string | null;
  readonly latest: { version: string; sha256: string; signature: string } | null;
}

const refuse = (message: string): ApiError => new ApiError(400, 'VALIDATION', message);
const missing = (): ApiError => new ApiError(404, 'NOT_FOUND', 'No such extension or version.');

/** Both fields, or nothing: an older package may lack one, and that must not break the list. */
const enginesOf = (e: {
  synqroy?: string | undefined;
  api?: string | undefined;
}): { engines?: { synqroy: string; api: string } } =>
  typeof e.synqroy === 'string' && typeof e.api === 'string'
    ? { engines: { synqroy: e.synqroy, api: e.api } }
    : {};

const versionOf = (r: Row): Version => ({
  id: String(r.ext_id),
  version: String(r.version),
  status: r.status as Status,
  sha256: String(r.sha256),
  size: Number(r.size),
  manifest: JSON.parse(String(r.manifest)) as Manifest,
  signature: r.signature as string | null,
  reason: r.reason as string | null,
  uploadedAt: Number(r.uploaded_at),
});

const semver = (v: Version): SemVer =>
  parseSemVer(v.version) ?? { major: 0, minor: 0, patch: 0, prerelease: undefined };
const newestFirst = (a: Version, b: Version): number => compareSemVer(semver(b), semver(a));

/** What an approval signs: the app checks this before it installs anything. */
export const signedText = (id: string, version: string, sha256: string): string =>
  `${id}\n${version}\n${sha256}`;

const KEY_FILE = 'market-key.pem';
const packageKey = (sha256: string): string => `packages/${sha256}.chx`;

/** The server's signing key, made on first start and kept in file storage. */
async function signingKey(blobs: Blobs) {
  const stored = await blobs.get(KEY_FILE);
  let pem = stored?.toString('utf8');
  if (pem === undefined) {
    pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    await blobs.put(KEY_FILE, Buffer.from(pem));
  }
  const key = createPrivateKey(pem);
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  return { key, publicKey };
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the shape is the contract
export async function marketStore(db: Db, blobs: Blobs, now: () => number) {
  const { key, publicKey } = await signingKey(blobs);

  const publisherOf = async (userId: string, on: Db = db): Promise<string | undefined> => {
    const r = await on.get('SELECT name FROM market_publishers WHERE user_id = ?', [userId]);
    return r === undefined ? undefined : String(r.name);
  };
  const versions = async (id: string, on: Db = db): Promise<Version[]> =>
    (await on.all('SELECT * FROM market_versions WHERE ext_id = ?', [id]))
      .map(versionOf)
      .sort(newestFirst);
  const latest = (all: readonly Version[]): Version | undefined =>
    all.find((v) => v.status === 'approved');
  const version = async (id: string, number: string, on: Db = db): Promise<Version> => {
    const r = await on.get('SELECT * FROM market_versions WHERE ext_id = ? AND version = ?', [
      id,
      number,
    ]);
    if (r === undefined) throw missing();
    return versionOf(r);
  };

  const listing = (
    v: Version,
    installs: number,
    stars: { n: number; average: number },
  ): Listing => ({
    id: v.id,
    name: v.manifest.displayName,
    publisher: v.id.split('.')[0] ?? '',
    description: v.manifest.description,
    version: v.version,
    categories: v.manifest.categories ?? [],
    installs,
    rating: stars.n === 0 ? null : Math.round(stars.average * 10) / 10,
    reviews: stars.n,
    updatedAt: v.uploadedAt,
    ...enginesOf(v.manifest.engines),
  });

  /** Every extension that has something to install, with its numbers: a few queries in all. */
  const published = async (): Promise<{ version: Version; listing: Listing }[]> => {
    const byId = new Map<string, Version[]>();
    for (const r of await db.all('SELECT * FROM market_versions')) {
      const v = versionOf(r);
      byId.set(v.id, [...(byId.get(v.id) ?? []), v]);
    }
    const installs = new Map(
      // The accounts that have it installed now: each one's saved installs, so an uninstall counts.
      (await db.all('SELECT id AS ext_id, COUNT(*) AS n FROM installations GROUP BY id')).map(
        (r) => [String(r.ext_id), Number(r.n)] as const,
      ),
    );
    const stars = new Map(
      (
        await db.all(
          'SELECT ext_id, COUNT(*) AS n, AVG(stars) AS a FROM market_reviews GROUP BY ext_id',
        )
      ).map((r) => [String(r.ext_id), { n: Number(r.n), average: Number(r.a) }] as const),
    );
    return [...byId.values()].flatMap((all) => {
      const v = latest(all.sort(newestFirst));
      return v === undefined
        ? []
        : [
            {
              version: v,
              listing: listing(v, installs.get(v.id) ?? 0, stars.get(v.id) ?? { n: 0, average: 0 }),
            },
          ];
    });
  };

  return {
    publicKey,
    publisherOf,
    versions,
    version,

    async claim(person: Person, name: string): Promise<void> {
      if (!PUBLISHER_NAME.test(name)) {
        throw refuse('Use 2 to 39 small letters, digits or dashes, starting with a letter.');
      }
      if (name === RESERVED && !person.isAdmin) throw refuse('That name is reserved.');
      await db.transaction(
        async (tx) => {
          if ((await publisherOf(person.userId, tx)) !== undefined) {
            throw refuse('You already have a name.');
          }
          if (
            (await tx.get('SELECT 1 AS x FROM market_publishers WHERE name = ?', [name])) !==
            undefined
          ) {
            throw refuse('That name is taken.');
          }
          await tx.run('INSERT INTO market_publishers VALUES (?,?,?)', [
            name,
            person.userId,
            now(),
          ]);
        },
        { lock: 'market:publishers' },
      );
    },

    /** Checks a package and puts it in the queue. */
    async upload(person: Person, data: Buffer): Promise<Version> {
      const publisher = await publisherOf(person.userId);
      if (publisher === undefined) throw refuse('Choose your publisher name first.');
      const loaded = loadZip(data, {
        dev: false,
        appVersion: EXT_COMPAT_VERSION,
        limits: { ...DEFAULT_ARCHIVE_LIMITS, maxArchiveBytes: MAX_PACKAGE_BYTES },
      });
      if (!loaded.ok) throw refuse(loaded.error.message);
      const { manifest, sha256, files } = loaded.value;
      if (manifest.id.split('.')[0] !== publisher) {
        throw refuse(`The id must start with "${publisher}.", your publisher name.`);
      }
      const text = (name: string): string =>
        (files.get(name)?.toString('utf8') ?? '').slice(0, MAX_DOC);
      /** The rules a new version must meet; checked before the file is stored, and again when it counts. */
      const check = async (on: Db): Promise<void> => {
        const waiting = await on.get(
          `SELECT COUNT(*) AS n FROM market_versions v JOIN market_extensions e ON e.id = v.ext_id
           WHERE e.publisher = ? AND v.status = 'pending'`,
          [publisher],
        );
        if (Number(waiting?.n ?? 0) >= MAX_WAITING) {
          throw refuse('Too many of your versions are waiting for approval.');
        }
        const earlier = (await versions(manifest.id, on))[0];
        const next = parseSemVer(manifest.version);
        if (
          next === undefined ||
          (earlier !== undefined && compareSemVer(next, semver(earlier)) <= 0)
        ) {
          throw refuse(`Use a version number higher than ${earlier?.version ?? '0.0.0'}.`);
        }
      };
      await check(db);
      // Named by its own hash, so a copy left by a refused upload does no harm.
      await blobs.put(packageKey(sha256), data);
      return db.transaction(
        async (tx) => {
          await check(tx);
          await tx.run('INSERT INTO market_extensions VALUES (?,?,?) ON CONFLICT(id) DO NOTHING', [
            manifest.id,
            publisher,
            now(),
          ]);
          await tx.run('INSERT INTO market_versions VALUES (?,?,?,?,?,?,?,?,?,?,?)', [
            manifest.id,
            manifest.version,
            'pending',
            sha256,
            data.length,
            JSON.stringify(manifest),
            text('README.md'),
            text('CHANGELOG.md'),
            null,
            null,
            now(),
          ]);
          return version(manifest.id, manifest.version, tx);
        },
        { lock: `market:upload:${publisher}` },
      );
    },

    async waiting(): Promise<Version[]> {
      return (
        await db.all("SELECT * FROM market_versions WHERE status = 'pending' ORDER BY uploaded_at")
      ).map(versionOf);
    },

    /** The version an admin compares a waiting one with. */
    async current(id: string): Promise<Version | undefined> {
      return latest(await versions(id));
    },

    async mine(userId: string): Promise<Version[]> {
      const publisher = await publisherOf(userId);
      if (publisher === undefined) return [];
      const out: Version[] = [];
      for (const r of await db.all(
        'SELECT id FROM market_extensions WHERE publisher = ? ORDER BY id',
        [publisher],
      )) {
        out.push(...(await versions(String(r.id))));
      }
      return out;
    },

    async approve(id: string, number: string): Promise<void> {
      const v = await version(id, number);
      if (v.status !== 'pending') throw refuse('That version is not waiting.');
      const signature = sign(null, Buffer.from(signedText(id, number, v.sha256)), key);
      await db.run(
        "UPDATE market_versions SET status = 'approved', signature = ? WHERE ext_id = ? AND version = ?",
        [signature.toString('base64'), id, number],
      );
    },

    async reject(id: string, number: string, reason: string): Promise<void> {
      if ((await version(id, number)).status !== 'pending') {
        throw refuse('That version is not waiting.');
      }
      await db.run(
        "UPDATE market_versions SET status = 'rejected', reason = ? WHERE ext_id = ? AND version = ?",
        [reason.slice(0, 500) || 'No reason given.', id, number],
      );
    },

    /** Takes back one approved version, or all of them when none is named. */
    async revoke(id: string, number: string | null, reason: string): Promise<void> {
      const hit = (await versions(id)).filter(
        (v) => v.status === 'approved' && (number === null || v.version === number),
      );
      if (hit.length === 0) throw missing();
      for (const v of hit) {
        await db.run(
          "UPDATE market_versions SET status = 'revoked', reason = ? WHERE ext_id = ? AND version = ?",
          [reason.slice(0, 500) || 'Taken back by an admin.', id, v.version],
        );
      }
    },

    /** Everyone may have an approved version; its publisher and admins may have any. */
    async package(person: Person | undefined, id: string, number: string): Promise<Buffer> {
      const v = await version(id, number);
      const owns = person !== undefined && (await publisherOf(person.userId)) === id.split('.')[0];
      if (v.status !== 'approved' && !owns && person?.isAdmin !== true) throw missing();
      const file = await blobs.get(packageKey(v.sha256));
      if (file === undefined) throw missing();
      return file;
    },

    async search(query: string, category: string, sort: Sort): Promise<Listing[]> {
      const q = query.trim().toLowerCase();
      const scored = (await published()).flatMap(({ version: v, listing: l }) => {
        const m = v.manifest;
        if (category !== '' && !(m.categories ?? []).includes(category)) return [];
        let score = 0;
        if (q !== '') {
          if (m.displayName.toLowerCase().includes(q) || l.id.includes(q)) score = 2;
          else if (`${m.description} ${(m.keywords ?? []).join(' ')}`.toLowerCase().includes(q)) {
            score = 1;
          } else return [];
        }
        return [{ score, listing: l }];
      });
      const by: Record<Sort, (a: (typeof scored)[0], b: (typeof scored)[0]) => number> = {
        relevance: (a, b) => b.score - a.score || b.listing.installs - a.listing.installs,
        installs: (a, b) => b.listing.installs - a.listing.installs,
        rating: (a, b) => (b.listing.rating ?? 0) - (a.listing.rating ?? 0),
        newest: (a, b) => b.listing.updatedAt - a.listing.updatedAt,
      };
      return scored
        .sort((a, b) => by[sort](a, b) || a.listing.name.localeCompare(b.listing.name))
        .slice(0, 100)
        .map((s) => s.listing);
    },

    async categories(): Promise<string[]> {
      return [
        ...new Set((await published()).flatMap((p) => p.version.manifest.categories ?? [])),
      ].sort();
    },

    async detail(id: string, viewer: string | undefined) {
      const all = await versions(id);
      const v = latest(all);
      if (v === undefined) throw missing();
      const docs = await db.get(
        'SELECT readme, changelog FROM market_versions WHERE ext_id = ? AND version = ?',
        [id, v.version],
      );
      const reviews: Review[] = (
        await db.all(
          'SELECT * FROM market_reviews WHERE ext_id = ? ORDER BY updated_at DESC LIMIT 100',
          [id],
        )
      ).map((r) => ({
        author: String(r.author),
        stars: Number(r.stars),
        text: String(r.text),
        updatedAt: Number(r.updated_at),
        mine: r.user_id === viewer,
        key: hashToken(`review:${String(r.user_id)}`),
      }));
      const installs = await db.get('SELECT COUNT(*) AS n FROM installations WHERE id = ?', [id]);
      const stars = await db.get(
        'SELECT COUNT(*) AS n, AVG(stars) AS a FROM market_reviews WHERE ext_id = ?',
        [id],
      );
      return {
        ...listing(v, Number(installs?.n ?? 0), {
          n: Number(stars?.n ?? 0),
          average: Number(stars?.a ?? 0),
        }),
        sha256: v.sha256,
        signature: v.signature ?? '',
        manifest: v.manifest,
        size: v.size,
        publishedAt: Math.min(
          ...all.filter((x) => x.status === 'approved').map((x) => x.uploadedAt),
        ),
        readme: (docs?.readme ?? '') as string,
        changelog: (docs?.changelog ?? '') as string,
        versions: all.filter((x) => x.status === 'approved').map((x) => x.version),
        reviewList: reviews,
        own: viewer !== undefined && (await publisherOf(viewer)) === id.split('.')[0],
      };
    },

    /** One per account, however many devices. */
    async installed(id: string, userId: string): Promise<void> {
      if (latest(await versions(id)) === undefined) throw missing();
      await db.run('INSERT INTO market_installs VALUES (?,?,?) ON CONFLICT DO NOTHING', [
        id,
        userId,
        now(),
      ]);
    },

    async review(
      id: string,
      userId: string,
      author: string,
      stars: number,
      text: string,
    ): Promise<void> {
      if (latest(await versions(id)) === undefined) throw missing();
      if ((await publisherOf(userId)) === id.split('.')[0]) {
        throw refuse('You cannot review your own.');
      }
      await db.run(
        `INSERT INTO market_reviews VALUES (?,?,?,?,?,?)
         ON CONFLICT(ext_id, user_id) DO UPDATE SET author = excluded.author, stars = excluded.stars,
           text = excluded.text, updated_at = excluded.updated_at`,
        [
          id,
          userId,
          author.slice(0, 80) || 'Someone',
          stars,
          text.trim().slice(0, MAX_REVIEW),
          now(),
        ],
      );
    },

    async removeReview(id: string, userId: string): Promise<void> {
      await db.run('DELETE FROM market_reviews WHERE ext_id = ? AND user_id = ?', [id, userId]);
    },

    /** For an admin, who knows a review only by the key shown with it. */
    async removeReviewByKey(id: string, reviewKey: string): Promise<void> {
      for (const r of await db.all('SELECT user_id FROM market_reviews WHERE ext_id = ?', [id])) {
        const userId = String(r.user_id);
        if (hashToken(`review:${userId}`) === reviewKey) {
          await db.run('DELETE FROM market_reviews WHERE ext_id = ? AND user_id = ?', [id, userId]);
        }
      }
    },

    /** Only copies that came from here are answered; a hand-made build is left alone. */
    async updates(installed: readonly { id: string; sha256: string }[]): Promise<Update[]> {
      const out: Update[] = [];
      for (const { id, sha256 } of installed) {
        const all = await versions(id);
        const mine = all.find((v) => v.sha256 === sha256);
        if (mine === undefined || (mine.status !== 'approved' && mine.status !== 'revoked')) {
          continue;
        }
        const next = latest(all);
        const newer =
          next !== undefined && compareSemVer(semver(next), semver(mine)) > 0 ? next : undefined;
        out.push({
          id,
          revoked: mine.status === 'revoked' ? (mine.reason ?? '') : null,
          latest:
            newer === undefined
              ? null
              : {
                  version: newer.version,
                  sha256: newer.sha256,
                  signature: newer.signature ?? '',
                },
        });
      }
      return out;
    },

    /** The age a published extension allows for a shared address; undefined when none does. */
    async sharedMaxAge(id: string, url: string): Promise<number | undefined> {
      const ages = (await versions(id))
        .filter((v) => v.status === 'approved')
        .flatMap((v) => v.manifest.sharedData ?? [])
        .filter((s) => s.url === url)
        .map((s) => s.maxAgeMinutes);
      return ages.length === 0 ? undefined : (ages[0] ?? 0) * 60_000;
    },

    /** A token for the command line; making one ends the last. */
    async newPublishToken(userId: string): Promise<string> {
      const token = `chx_${secretToken()}`;
      await db.run(
        `INSERT INTO market_tokens VALUES (?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at`,
        [userId, hashToken(token), now()],
      );
      return token;
    },
    async tokenOwner(token: string): Promise<string | undefined> {
      const r = await db.get('SELECT user_id FROM market_tokens WHERE hash = ?', [
        hashToken(token),
      ]);
      return r === undefined ? undefined : String(r.user_id);
    },

    /** A banned developer's versions come down: approved ones are taken back, waiting ones refused. */
    async removeDeveloper(userId: string, reason: string): Promise<void> {
      const publisher = await publisherOf(userId);
      if (publisher === undefined) return;
      for (const e of await db.all('SELECT id FROM market_extensions WHERE publisher = ?', [
        publisher,
      ])) {
        for (const v of await versions(String(e.id))) {
          if (v.status !== 'approved' && v.status !== 'pending') continue;
          await db.run(
            'UPDATE market_versions SET status = ?, reason = ? WHERE ext_id = ? AND version = ?',
            [v.status === 'approved' ? 'revoked' : 'rejected', reason, v.id, v.version],
          );
        }
      }
      await db.run('DELETE FROM market_tokens WHERE user_id = ?', [userId]);
    },

    /** The newest reviews, for an admin who may remove them. */
    async recentReviews(
      limit: number,
    ): Promise<{ extId: string; key: string; author: string; stars: number; text: string }[]> {
      return (
        await db.all('SELECT * FROM market_reviews ORDER BY updated_at DESC LIMIT ?', [limit])
      ).map((r) => ({
        extId: String(r.ext_id),
        key: hashToken(`review:${String(r.user_id)}`),
        author: String(r.author),
        stars: Number(r.stars),
        text: String(r.text),
      }));
    },

    /** A deleted account takes its reviews and sign-ins; the name stays taken. */
    async forget(userId: string): Promise<void> {
      for (const table of ['market_reviews', 'market_installs', 'market_tokens']) {
        await db.run(`DELETE FROM ${table} WHERE user_id = ?`, [userId]);
      }
      await db.run("UPDATE market_publishers SET user_id = 'gone:' || name WHERE user_id = ?", [
        userId,
      ]);
    },
  };
}

export type Market = Awaited<ReturnType<typeof marketStore>>;
