/**
 * Idempotent seed: safe to run any number of times (BE-plan §4 S0.6).
 *   1. Platform tenant "Prepjini"
 *   2. Super admin from SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD (password is never overwritten)
 *   3. Sample taxonomy (Maths › Trigonometry…, English, Hindi)
 *
 * Usage: npm run seed
 */
import '../src/config/env';
import bcrypt from 'bcryptjs';
import type { Transaction } from 'sequelize';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { sequelize } from '../src/config/db.config';
import { closeDb, initDb, models } from '../src/db';
import { audit } from '../src/modules/admin/audit.service';
import { normalizeGrades, unionGrades } from '../src/modules/taxonomy/grades';
import { slugify } from '../src/modules/taxonomy/slug';
import { invalidateTreeCache } from '../src/modules/taxonomy/service';
import { closeRedis, connectRedis } from '../src/config/redis';
import type { Language, TaxonomyLevel, TranslationLocale } from '../src/shared/enums';

const { Tenant, User, TaxonomyNode } = models;

interface SeedNode {
  name: string;
  /** Name per UI locale other than English, e.g. { hi: 'गणित' }. */
  translations?: Partial<Record<TranslationLocale, string>>;
  description?: string;
  /** Chapters only. Topics/subtopics copy their chapter's; a subject gets the union of its chapters. */
  grades?: number[];
  boards?: string[];
  exams?: string[];
  languages?: Language[];
  children?: SeedNode[];
}

const LEVELS: TaxonomyLevel[] = ['subject', 'chapter', 'topic', 'subtopic'];

const TAXONOMY: SeedNode[] = [
  {
    name: 'Maths',
    translations: { hi: 'गणित' },
    boards: ['CBSE', 'ICSE'],
    exams: ['PSAT89', 'JEE_MAIN'],
    languages: ['en', 'hi'],
    children: [
      {
        name: 'Trigonometry',
        translations: { hi: 'त्रिकोणमिति' },
        grades: [10],
        children: [
          {
            name: 'Heights and distances',
            translations: { hi: 'ऊँचाई और दूरी' },
            children: [
              {
                name: 'Angle of elevation',
                translations: { hi: 'उन्नयन कोण' },
                description:
                  'Use the angle of elevation and trigonometric ratios (mainly tan) to find heights and distances of objects such as towers, trees and buildings.',
              },
              {
                name: 'Angle of depression',
                translations: { hi: 'अवनमन कोण' },
                description:
                  'Recognise that the angle of depression equals the alternate angle of elevation, and solve height and distance problems seen from a height.',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'English',
    boards: ['CBSE', 'ICSE'],
    exams: ['PSAT89'],
    languages: ['en'],
    children: [
      {
        name: 'Grammar',
        grades: [6, 7, 8, 9, 10],
        children: [
          {
            name: 'Tenses',
            children: [
              {
                name: 'Simple present tense',
                description:
                  'Form and use the simple present tense for habits, general truths and timetables.',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'Hindi',
    translations: { hi: 'हिन्दी' },
    boards: ['CBSE'],
    languages: ['hi'],
    children: [
      {
        name: 'Grammar',
        translations: { hi: 'व्याकरण' },
        grades: [6, 7, 8, 9, 10],
        children: [
          {
            name: 'Sandhi',
            translations: { hi: 'संधि' },
            children: [
              {
                name: 'Swar sandhi',
                translations: { hi: 'स्वर संधि' },
                description: 'स्वर संधि के भेद (दीर्घ, गुण, वृद्धि, यण, अयादि) पहचानना और संधि-विच्छेद करना।',
              },
            ],
          },
        ],
      },
    ],
  },
];

/** Writes `grades` only when it differs, so re-running the seed fixes old rows without churn. */
const syncGrades = async (row: InstanceType<typeof TaxonomyNode>, grades: number[], t: Transaction) => {
  if (row.grades.join(',') !== grades.join(',')) await row.update({ grades }, { transaction: t });
};

/**
 * Grade rule (replaces spec grade_min/grade_max): a chapter's `grades` are the source of truth,
 * its topics/subtopics get exactly the same, and a subject gets the union of its chapters.
 */
const upsertNode = async (
  node: SeedNode,
  parent: InstanceType<typeof TaxonomyNode> | null,
  depth: number,
  inherited: Pick<SeedNode, 'boards' | 'exams' | 'languages'> & { grades: number[] },
  t: Transaction,
  counts: { created: number; existing: number },
) => {
  const level = LEVELS[depth]!;
  if (level !== 'chapter' && node.grades) {
    throw new Error(`[seed] "${node.name}": grades can only be set on chapters`);
  }
  if (level === 'chapter' && !node.grades?.length) {
    throw new Error(`[seed] chapter "${node.name}" needs grades`);
  }
  const grades =
    level === 'subject' ? [] : level === 'chapter' ? normalizeGrades(node.grades!) : inherited.grades;

  const slug = slugify(node.name);
  const tags = {
    boards: node.boards ?? inherited.boards ?? [],
    exams: node.exams ?? inherited.exams ?? [],
    languages: node.languages ?? inherited.languages ?? ['en'],
  };
  let row = await TaxonomyNode.findOne({ where: { parentId: parent?.id ?? null, slug }, transaction: t });
  if (row) {
    counts.existing++;
  } else {
    row = await TaxonomyNode.create(
      {
        parentId: parent?.id ?? null,
        level,
        name: node.name,
        slug,
        path: parent ? `${parent.path}.${slug}` : slug,
        description: node.description ?? null,
        ...tags,
        grades,
        status: 'active',
      },
      { transaction: t },
    );
    counts.created++;
  }
  // Add missing translations only, so an admin's later edits are kept.
  for (const [locale, name] of Object.entries(node.translations ?? {})) {
    await sequelize.query(
      `INSERT INTO taxonomy_node_translations (id, node_id, locale, name)
       VALUES (pj_uuidv7(), :nodeId, :locale, :name) ON CONFLICT (node_id, locale) DO NOTHING`,
      { replacements: { nodeId: row.id, locale, name }, transaction: t },
    );
  }

  const children: InstanceType<typeof TaxonomyNode>[] = [];
  for (const [i, child] of (node.children ?? []).entries()) {
    const c = await upsertNode(child, row, depth + 1, { ...tags, grades }, t, counts);
    if (c.sortOrder !== i) await c.update({ sortOrder: i }, { transaction: t });
    children.push(c);
  }

  await syncGrades(row, level === 'subject' ? unionGrades(children.map((c) => c.grades)) : grades, t);
  return row;
};

const main = async () => {
  await initDb({ sync: true });

  await sequelize.transaction(async (t) => {
    // 1. platform tenant
    const [tenant, tenantCreated] = await Tenant.findOrCreate({
      where: { slug: 'prepjini' },
      defaults: { name: 'Prepjini', slug: 'prepjini', isPlatform: true },
      transaction: t,
    });
    logger.info(`[seed] platform tenant ${tenantCreated ? 'created' : 'exists'} (${tenant.id})`);

    // 2. super admin
    let adminId: string | null = null;
    if (env.SUPER_ADMIN_EMAIL && env.SUPER_ADMIN_PASSWORD) {
      const email = env.SUPER_ADMIN_EMAIL.toLowerCase();
      let admin = await User.findOne({ where: { email }, transaction: t });
      if (!admin) {
        admin = await User.create(
          {
            tenantId: tenant.id,
            email,
            fullName: env.SUPER_ADMIN_NAME,
            role: 'super_admin',
            passwordHash: await bcrypt.hash(env.SUPER_ADMIN_PASSWORD, 12),
            emailVerifiedAt: new Date(),
          },
          { transaction: t },
        );
        await audit.record(
          null,
          'user.create',
          'user',
          admin.id,
          null,
          { email, role: 'super_admin', via: 'seed' },
          {
            transaction: t,
          },
        );
        logger.info(`[seed] super admin created: ${email}`);
      } else {
        logger.info(`[seed] super admin exists: ${email} (password not changed)`);
      }
      adminId = admin.id;
    } else {
      logger.warn('[seed] SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD not set: no super admin created');
    }

    // 3. sample taxonomy
    const counts = { created: 0, existing: 0 };
    for (const [i, subject] of TAXONOMY.entries()) {
      const row = await upsertNode(subject, null, 0, { grades: [] }, t, counts);
      if (row.sortOrder !== i) await row.update({ sortOrder: i }, { transaction: t });
    }
    if (counts.created) {
      await audit.record(
        adminId ? { tenantId: tenant.id, userId: adminId } : null,
        'taxonomy.seed',
        'taxonomy_node',
        null,
        null,
        counts,
        {
          transaction: t,
        },
      );
    }
    logger.info(`[seed] taxonomy: ${counts.created} created, ${counts.existing} already existed`);
  });
};

/** A running API caches the tree for up to an hour; drop it so seeded nodes show up at once. */
const clearTreeCache = async () => {
  try {
    await connectRedis();
    await invalidateTreeCache();
  } catch (err) {
    logger.warn(`[seed] could not clear the taxonomy cache (is Redis running?): ${(err as Error).message}`);
  }
};

main()
  .then(clearTreeCache)
  .then(() => logger.info('[seed] done'))
  .catch((err: Error) => {
    logger.error(`[seed] failed: ${err.message}`, { stack: err.stack });
    process.exitCode = 1;
  })
  .finally(() => Promise.allSettled([closeDb(), closeRedis()]));
