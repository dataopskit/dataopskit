import { REPO_URL } from './owner.ts';

const issues = `${REPO_URL}/issues/new`;

export const suggestToolUrl = issues + '?template=tool-idea.md';

export function toolFeedbackUrl(
  action: 'Report a problem' | 'Suggest an improvement',
  id: string,
  name: string,
  pagePath: string,
): string {
  const params = new URLSearchParams({
    title: `[${id}] ${action}: ${name}`,
    body: [
      `Tool: ${name} (${id})`,
      `Page: ${pagePath}`,
      '',
      'Please use synthetic examples. Do not paste real data, files, results, or secrets.',
      '',
      action === 'Report a problem'
        ? 'What happened, what did you expect, and how can we reproduce it?'
        : 'What would you change, and what would it help you do?',
    ].join('\n'),
  });
  return issues + '?' + params;
}
