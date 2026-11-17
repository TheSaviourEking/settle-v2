/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "domain-is-pure",
      severity: "error",
      comment: "domain depends only on contracts",
      from: { path: "(^|/)packages/domain/src" },
      to: { path: "(^|/)(packages/(persistence|adapter-[^/]+|fakes|application|ports)|apps)/" },
    },
    {
      name: "application-no-infra",
      severity: "error",
      comment: "application never imports infrastructure or apps",
      from: { path: "(^|/)packages/application/src" },
      to: { path: "(^|/)(packages/(persistence|adapter-[^/]+|fakes)|apps)/" },
    },
    {
      name: "ports-only-contracts",
      severity: "error",
      comment: "ports may import only contracts",
      from: { path: "(^|/)packages/ports/src" },
      to: {
        path: "(^|/)(packages|apps)/",
        pathNot: "(^|/)packages/(ports|contracts)/",
      },
    },
    {
      name: "no-provider-names-outside-adapter",
      severity: "error",
      comment: "adapter-onswitch is imported only by composition roots and its own tests",
      from: {
        pathNot: [
          "(^|/)apps/[^/]+/src/compose\\.ts$",
          "(^|/)packages/adapter-onswitch/",
        ],
      },
      to: { path: "(^|/)packages/adapter-onswitch/" },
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
    exclude: { path: "(^|/)dist/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.depcruise.json" },
  },
};
