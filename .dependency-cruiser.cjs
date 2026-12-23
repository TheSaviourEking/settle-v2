// Test files may import test harnesses and fakes; source files stay strictly checked.
const TEST_FILE = "\\.test\\.ts$";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "domain-is-pure",
      severity: "error",
      comment: "domain depends only on contracts",
      from: { path: "(^|/)packages/domain/src", pathNot: TEST_FILE },
      to: { path: "(^|/)(packages/(persistence|adapter-[^/]+|fakes|application|ports|observability)|apps)/" },
    },
    {
      name: "application-no-infra",
      severity: "error",
      comment: "application never imports infrastructure or apps",
      from: { path: "(^|/)packages/application/src", pathNot: TEST_FILE },
      to: { path: "(^|/)(packages/(persistence|adapter-[^/]+|fakes|observability)|apps)/" },
    },
    {
      name: "contracts-standalone",
      severity: "error",
      comment: "contracts is the bottom layer: it imports no workspace package",
      from: { path: "(^|/)packages/contracts/src", pathNot: TEST_FILE },
      to: { path: "(^|/)(packages|apps)/", pathNot: "(^|/)packages/contracts/" },
    },
    {
      name: "infra-never-imports-apps",
      severity: "error",
      comment: "persistence, adapters, observability and fakes sit below the apps and never import them",
      from: { path: "(^|/)packages/(persistence|adapter-[^/]+|fakes|observability)/" },
      to: { path: "(^|/)apps/" },
    },
    {
      name: "ports-only-contracts",
      severity: "error",
      comment: "ports may import only contracts",
      from: { path: "(^|/)packages/ports/src", pathNot: TEST_FILE },
      to: {
        path: "(^|/)(packages|apps)/",
        pathNot: "(^|/)packages/(ports|contracts)/",
      },
    },
    {
      name: "no-provider-names-outside-adapter",
      severity: "error",
      comment: "provider adapters are imported only by composition roots and their own tests",
      from: {
        pathNot: [
          "(^|/)apps/[^/]+/src/compose\\.ts$",
          "(^|/)packages/adapter-(onswitch|alchemy|ses|zeptomail|brevo|ofac|dojah)/",
        ],
      },
      to: { path: "(^|/)packages/adapter-(onswitch|alchemy|ses|zeptomail|brevo|ofac|dojah)/" },
    },
    {
      name: "breakglass-stays-offline",
      severity: "error",
      comment:
        "escrow's open() runs only on the offline break-glass machine (ADR 0006): only the break-glass tool (tools/escrow) and adapter-escrow's own tests import it; no app, package or main entry does",
      from: {
        pathNot: [
          "(^|/)packages/adapter-escrow/src/(breakglass[^/]*|[^/]*\\.test)\\.ts$",
          // Anchored: the real tool, or its dependency-cruiser fixture. An apps/**/tools/escrow path is not exempt.
          "^(tools/fixtures/)?tools/escrow/",
        ],
      },
      to: { path: "(^|/)packages/adapter-escrow/src/breakglass\\.ts$" },
    },
    {
      name: "webauthn-in-adapter-only",
      severity: "error",
      comment:
        "the WebAuthn server library is reached only through PasskeyVerifier: only packages/adapter-webauthn imports it (resolved or not)",
      from: { pathNot: ["(^|/)packages/adapter-webauthn/"] },
      to: { path: "(^|/)@simplewebauthn/server($|/)" },
    },
    {
      name: "webauthn-in-adapter-only",
      severity: "error",
      comment: "the WebAuthn browser library runs only in the console's pages: only apps/web imports it (resolved or not)",
      from: { pathNot: ["(^|/)apps/web/"] },
      to: { path: "(^|/)@simplewebauthn/browser($|/)" },
    },
    {
      name: "web-push-in-adapter-only",
      severity: "error",
      comment: "the Web Push library is reached only through PushSender: only packages/adapter-webpush imports it (resolved or not)",
      from: { pathNot: ["(^|/)packages/adapter-webpush/"] },
      to: { path: "(^|/)web-push($|/)" },
    },
    {
      name: "fake-schema-is-migrator-only",
      severity: "error",
      comment:
        "the fake schema is created by `migrate --with-fakes` (owner connection); apps and adapters never create it, only tests and test harnesses do",
      from: {
        pathNot: [TEST_FILE, "(^|/)packages/persistence/src/migrateCli\\.ts$", "(^|/)apps/[^/]+/src/testing/"],
      },
      to: { path: "(^|/)packages/persistence/src/fakeSchema\\.ts$" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(dist|\.next|\.next-e2e)/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.depcruise.json" },
  },
};
