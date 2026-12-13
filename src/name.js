// The product's name in one place, so a rename is one edit: the CLI, the ref namespace, the policy file, branch names.
export const NAME = 'docket';
export const REFS = `refs/${NAME}/`;          // state lives in git refs on the remote: no database
export const POLICY_FILE = `${NAME}.json`;     // rules, read from the base branch
export const BRANCH_PREFIX = `${NAME}/`;       // attempt branches: docket/<intent>/<attempt>
