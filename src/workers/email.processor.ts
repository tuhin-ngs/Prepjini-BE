import type { Job } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { maskEmail, type EmailJob } from '../shared/email';

/**
 * Sends transactional emails. S0 has no email provider wired yet: in development the email is
 * logged (including the link, so you can click it); in other environments only the template
 * and masked recipient are logged.
 * TODO(S0 follow-up): plug in the LearnJini provider (SendGrid/nodemailer) here.
 */
export const emailProcessor = async (job: Job<EmailJob>) => {
  const { template, to, data } = job.data;
  if (env.NODE_ENV === 'development') {
    logger.info(`[email:dev] ${template} -> ${maskEmail(to)}`, { link: data.link });
  } else {
    logger.warn(`[email] no provider configured; dropped ${template} -> ${maskEmail(to)}`);
  }
  return { delivered: env.NODE_ENV === 'development' ? 'logged' : 'dropped' };
};
