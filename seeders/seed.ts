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
import type { Language, TaxonomyLevel } from '../src/shared/enums';

const { Tenant, User, TaxonomyNode } = models;

/** ltree labels allow only [A-Za-z0-9_]. */
export const slugify = (name: string) =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

interface SeedNode {
  name: string;
  nameHi?: string;
  description?: string;
  gradeMin?: number;
  gradeMax?: number;
  boards?: string[];
  exams?: string[];
  languages?: Language[];
  children?: SeedNode[];
}

const LEVELS: TaxonomyLevel[] = ['subject', 'chapter', 'topic', 'subtopic'];

const TAXONOMY: SeedNode[] = [
  {
    name: 'Maths',
    nameHi: 'गणित',
    gradeMin: 6,
    gradeMax: 12,
    boards: ['CBSE', 'ICSE'],
    exams: ['PSAT89', 'JEE_MAIN'],
    languages: ['en', 'hi'],
    children: [
      {
        name: 'Trigonometry',
        nameHi: 'त्रिकोणमिति',
        children: [
          {
            name: 'Heights and distances',
            nameHi: 'ऊँचाई और दूरी',
            children: [
              {
                name: 'Angle of elevation',
                nameHi: 'उन्नयन कोण',
                description:
                  'Use the angle of elevation and trigonometric ratios (mainly tan) to find heights and distances of objects such as towers, trees and buildings.',
                gradeMin: 10,
                gradeMax: 10,
              },
              {
                name: 'Angle of depression',
                nameHi: 'अवनमन कोण',
                description:
                  'Recognise that the angle of depression equals the alternate angle of elevation, and solve height and distance problems seen from a height.',
                gradeMin: 10,
                gradeMax: 10,
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'English',
    gradeMin: 6,
    gradeMax: 10,
    boards: ['CBSE', 'ICSE'],
    exams: ['PSAT89'],
    languages: ['en'],
    children: [
      {
        name: 'Grammar',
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
    nameHi: 'हिन्दी',
    gradeMin: 6,
    gradeMax: 10,
    boards: ['CBSE'],
    languages: ['hi'],
    children: [
      {
        name: 'Grammar',
        nameHi: 'व्याकरण',
        children: [
          {
            name: 'Sandhi',
            nameHi: 'संधि',
            children: [
              {
                name: 'Swar sandhi',
                nameHi: 'स्वर संधि',
                description: 'स्वर संधि के भेद (दीर्घ, गुण, वृद्धि, यण, अयादि) पहचानना और संधि-विच्छेद करना।',
              },
            ],
          },
        ],
      },
    ],
  },
];

const upsertNode = async (
  node: SeedNode,
  parent: InstanceType<typeof TaxonomyNode> | null,
  depth: number,
  inherited: Pick<SeedNode, 'gradeMin' | 'gradeMax' | 'boards' | 'exams' | 'languages'>,
  t: Transaction,
  counts: { created: number; existing: number },
) => {
  const slug = slugify(node.name);
  const tags = {
    gradeMin: node.gradeMin ?? inherited.gradeMin,
    gradeMax: node.gradeMax ?? inherited.gradeMax,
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
        level: LEVELS[depth]!,
        name: node.name,
        nameHi: node.nameHi ?? null,
        slug,
        path: parent ? `${parent.path}.${slug}` : slug,
        description: node.description ?? null,
        ...tags,
        gradeMin: tags.gradeMin ?? null,
        gradeMax: tags.gradeMax ?? null,
        status: 'active',
      },
      { transaction: t },
    );
    counts.created++;
  }
  for (const [i, child] of (node.children ?? []).entries()) {
    const c = await upsertNode(child, row, depth + 1, tags, t, counts);
    if (c.sortOrder !== i) await c.update({ sortOrder: i }, { transaction: t });
  }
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
      const row = await upsertNode(subject, null, 0, {}, t, counts);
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

main()
  .then(() => logger.info('[seed] done'))
  .catch((err: Error) => {
    logger.error(`[seed] failed: ${err.message}`, { stack: err.stack });
    process.exitCode = 1;
  })
  .finally(() => closeDb());
