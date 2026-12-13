// Deploy Subscriptions at an address that is the same on every chain.
//
//   npx hardhat run scripts/deploy-subscriptions.cjs --network <name>
//   DRY_RUN=1 ...                      only print the address, send nothing
//
// It goes through the widely deployed deterministic deployment proxy with a fixed salt, so the address depends only
// on the bytecode. The contract has no constructor arguments, no owner, and nothing that can be changed later.
const { ethers, network } = require("hardhat");

const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = ethers.ZeroHash;

async function main() {
  const dry = !!process.env.DRY_RUN;
  const [deployer] = await ethers.getSigners();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const init = (await ethers.getContractFactory("Subscriptions")).bytecode;
  const address = ethers.getCreate2Address(PROXY, SALT, ethers.keccak256(init));
  console.log(`chain ${chainId} (${network.name})`);
  console.log(`subscriptions ${address}`);
  if ((await ethers.provider.getCode(address)) !== "0x") return console.log("already deployed");
  if (dry) return;
  if ((await ethers.provider.getCode(PROXY)) === "0x") throw new Error("The deterministic deployment proxy is not on this chain (" + PROXY + ")");
  const tx = await deployer.sendTransaction({ to: PROXY, data: ethers.concat([SALT, init]) });
  await tx.wait();
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("Deployment did not produce code at " + address);
  console.log(`deployed in ${tx.hash}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
