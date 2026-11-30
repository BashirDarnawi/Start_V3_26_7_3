// The byte budgets of the built bundles. test-architecture.js and test-mobile-ui.js both read them
// from here, so the two can never disagree. Why each one is what it is: see test-architecture.js.
module.exports = {
  STARTUP_BUNDLE_BYTES: 2.5 * 1024 * 1024,  // script.js
  LAZY_BUNDLE_BYTES: 1.05 * 1024 * 1024     // studio.js and every other lazy bundle
};
