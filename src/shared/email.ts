import { getQueue, QUEUE_NAMES } from '../config/queue.config';

export type EmailTemplate =
  | 'password_reset'
  | 'welcome'
  | 'ai_budget_alert'
  // question requests (teacher → admin): new request; request fulfilled / partly fulfilled / rejected
  | 'question_request_new'
  | 'question_request_done'
  | 'question_request_rejected';

export interface EmailJob {
  template: EmailTemplate;
  to: string;
  data: Record<string, string>;
}

/** Emails are always sent by the worker (src/workers/email.processor.ts), never inline. */
export const enqueueEmail = (job: EmailJob) => getQueue(QUEUE_NAMES.email).add('send', job);

/** "gaurav@example.com" -> "g***@example.com" for logs. */
export const maskEmail = (email: string) => {
  const [user, domain] = email.split('@');
  return `${user?.[0] ?? ''}***@${domain ?? ''}`;
};
