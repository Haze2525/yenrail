// Coverage instruments the contracts and compiles them without the optimizer, which runs out of stack slots in the
// functions with many arguments. The Yul optimizer's stack allocation fixes that. Test doubles are not measured.
module.exports = {
  skipFiles: ["test", "experimental"],
  configureYulOptimizer: true,
};
