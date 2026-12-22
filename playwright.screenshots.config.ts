import base from './playwright.config.ts';

export default { ...base, testIgnore: undefined, testMatch: 'screenshots.spec.ts' };
