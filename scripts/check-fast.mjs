/**
 * The plain local check: select()'s affected plan with the slow checks taken out. CI, --full and
 * hooks get the plan back unchanged.
 */

// WHY: Dropping a check here is safe only while a workflow runs it; check-fast.test.mjs holds that.
export function fast(plan, { ci, full, hook, changed, routes }) {
  if (ci || full || hook) return plan;
  const desktopTests = plan.desktopTests.filter(file => !routes.browsers.has(file));
  const browserTests = desktopTests.length < plan.desktopTests.length || plan.siteSpecs.length > 0
    || plan.siteLabelBrowser || plan.siteShortcutBrowser;
  return {
    ...plan,
    left: [
      (plan.desktopTsc || plan.site || plan.rust) && "dead code",
      plan.rust && "test-target Clippy",
      plan.rust && "integration tests",
      plan.rustDesktopBins && "desktop Rust tests",
      browserTests && "browser tests",
      plan.site && "the website type check",
      plan.verifierTests && "slow checker tests",
    ].filter(Boolean),
    fast: true,
    all: false,
    mjsSyntaxFiles: plan.mjsSyntaxFiles.filter(file => changed.includes(file)),
    verifierFiles: routes.hookVerifierTests,
    desktopTests,
    desktop: desktopTests.length > 0,
    rustIntegrationTargets: plan.rustCoreLib ? ["properties"] : [],
    rustDesktopBins: false,
    siteSpecs: [],
    siteServers: false,
    siteLabelBrowser: false,
    siteShortcutBrowser: false,
  };
}
