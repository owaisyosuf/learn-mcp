// Every Neon database this step has: the list the scripts and the tests work through, so a
// migration can't be forgotten on one of them. The names on the right are settings in .dev.vars.
//
//   binding    the Worker binding that reaches it (src/router.ts)
//   owner      the owner's connection string: migrations and seeding only
//   connector  where `npm run db:connector` saves the limited role's login
export const DATABASES = [
	{ use: "dev", binding: "HYPERDRIVE", owner: "DATABASE_URL", connector: "CONNECTOR_DATABASE_URL" },
	{ use: "test", binding: "HYPERDRIVE", owner: "TEST_DATABASE_URL", connector: "CONNECTOR_TEST_DATABASE_URL" },
	{ use: "test", binding: "HYPERDRIVE_ENTERPRISE", owner: "ENTERPRISE_TEST_DATABASE_URL", connector: "CONNECTOR_ENTERPRISE_TEST_DATABASE_URL" },
	// Live: Hyperdrive asks for the password on its own, so only that is saved.
	{ use: "live", binding: "HYPERDRIVE", owner: "STEP07_DATABASE_URL", connector: "CONNECTOR_STEP07_PASSWORD" },
	{ use: "live", binding: "HYPERDRIVE_ENTERPRISE", owner: "ENTERPRISE_STEP07_DATABASE_URL", connector: "CONNECTOR_ENTERPRISE_STEP07_PASSWORD" },
] as const;
