import { parseAndValidateConfig, type FormalitiesConfig } from '../types/config.ts';

// Reads .github/formalities.json for a feature that has no check run to report
// an unreadable config on. A config that cannot be read does not say whether
// the feature is on, so this throws: the delivery fails, nothing is written
// and the reason is in the delivery log for a redelivery.
// `configRes` is the answer of graphqlBatchFetchFiles for the file.
export function readDefaultBranchConfig(configRes: any, repoFullname: string, feature: string): FormalitiesConfig {
  if (configRes?.error) {
    throw new Error(`Failed to fetch repository config for ${feature}: ${configRes.error.message}`);
  }
  // A field a partial GraphQL error emptied is not an absent file.
  if (configRes?.failed) {
    throw new Error(`Repository config .github/formalities.json in ${repoFullname} was lost to a partial GraphQL error, so the ${feature} cannot tell whether it is enabled`);
  }
  if (configRes?.exists && configRes.content === null) {
    throw new Error(`Repository config .github/formalities.json in ${repoFullname} is not a text file, so the ${feature} cannot tell whether it is enabled`);
  }

  const { config, error, partial } = parseAndValidateConfig(configRes?.content ?? null);
  if (error && !partial) {
    throw new Error(`Repository config .github/formalities.json in ${repoFullname} could not be parsed, so the ${feature} cannot tell whether it is enabled: ${error}`);
  }
  if (error) {
    console.warn(`Repository config .github/formalities.json in ${repoFullname}: the fields named here fell back to their defaults: ${error}`);
  }
  return config;
}
