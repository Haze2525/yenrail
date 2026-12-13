// Deploy the factory and one escrow, at addresses that are the same on every chain.
//
//   TOKEN=0x... MAX=10000 PROJECT_RECIPIENT=0x... PROJECT_FEE=1 npx hardhat run scripts/deploy.cjs --network <name>
//   PROJECT_RECIPIENT / PROJECT_FEE: the project's share of each deal's fee (token units), fixed for good. On Polygon
//                      it is the project's 5 by default (PROJECT_FEE=0 for none); elsewhere none unless both are set.
//                      Deals in this escrow must then have a fee of at least PROJECT_FEE
//   DRY_RUN=1 ...                      only print the addresses, send nothing
//
// The factory is created through the widely deployed deterministic deployment proxy
// (0x4e59b44847b379578588920cA78FbF26c0B4956C, "Arachnid's CREATE2 deployer") with a fixed salt,
// so its address depends only on its bytecode. The escrow address then depends only on the
// factory address, the token, the cap and the project fee. Nothing here has an owner or can be changed later.
const { ethers, network } = require("hardhat");

const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = ethers.ZeroHash;
// the project's address (the maintainer's own wallet), the same one the checkout's PROJECT_FEE pays
const PROJECT = { recipient: "0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f", fee: "5" }; // the contract refuses less than 1 for JPYC on Polygon

async function main() {
  const tokenAddr = process.env.TOKEN;
  if (!tokenAddr || !ethers.isAddress(tokenAddr)) throw new Error("Set TOKEN to the token address");
  if (!process.env.MAX) throw new Error("Set MAX to the per-deal cap in token units, e.g. MAX=10000");
  const dry = !!process.env.DRY_RUN;
  const [deployer] = await ethers.getSigners();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  // On Polygon the project's 5 per deal is the default (PROJECT_FEE=0 for none); elsewhere none unless both are set
  if (chainId === 137n && process.env.PROJECT_RECIPIENT == null && process.env.PROJECT_FEE == null) {
    process.env.PROJECT_RECIPIENT = PROJECT.recipient;
    process.env.PROJECT_FEE = PROJECT.fee;
  }
  if (process.env.PROJECT_FEE === "0") {
    delete process.env.PROJECT_FEE;
    delete process.env.PROJECT_RECIPIENT;
  }
  const projectRecipient = process.env.PROJECT_RECIPIENT ? ethers.getAddress(process.env.PROJECT_RECIPIENT) : ethers.ZeroAddress;
  if (!!process.env.PROJECT_FEE !== (projectRecipient !== ethers.ZeroAddress)) throw new Error("Set both PROJECT_RECIPIENT and PROJECT_FEE, or neither");

  if ((await ethers.provider.getCode(PROXY)) === "0x") throw new Error("The deterministic deployment proxy is not on this chain (" + PROXY + ")");
  const token = new ethers.Contract(tokenAddr, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const [decimals, symbol] = await Promise.all([token.decimals(), token.symbol()]);
  const max = ethers.parseUnits(process.env.MAX, decimals);
  const projectFee = process.env.PROJECT_FEE ? ethers.parseUnits(process.env.PROJECT_FEE, decimals) : 0n;

  const Factory = await ethers.getContractFactory("EscrowFactory");
  const init = Factory.bytecode;
  const factoryAddr = ethers.getCreate2Address(PROXY, SALT, ethers.keccak256(init));
  const Escrow = await ethers.getContractFactory("ServiceEscrow");
  const escrowInit = ethers.concat([Escrow.bytecode, ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256", "address", "uint256"], [tokenAddr, max, projectRecipient, projectFee])]);
  const escrowAddr = ethers.getCreate2Address(factoryAddr, SALT, ethers.keccak256(escrowInit));

  console.log(`chain ${chainId} (${network.name}), deployer ${deployer.address}`);
  console.log(`token ${symbol} ${tokenAddr}, ${decimals} decimals, cap ${process.env.MAX}`);
  console.log(`project fee ${process.env.PROJECT_FEE || 0} to ${projectRecipient}`);
  console.log(`factory ${factoryAddr}`);
  console.log(`escrow  ${escrowAddr}`);
  if (dry) return;

  if ((await ethers.provider.getCode(factoryAddr)) === "0x") {
    const tx = await deployer.sendTransaction({ to: PROXY, data: ethers.concat([SALT, init]) });
    await tx.wait();
    console.log(`factory deployed in ${tx.hash}`);
  } else console.log("factory already deployed");
  const factory = Factory.attach(factoryAddr);
  if ((await factory.addressOf(tokenAddr, max, projectRecipient, projectFee)) !== escrowAddr) throw new Error("Address mismatch: the compiled bytecode differs from what the factory holds");

  let fromBlock;
  if ((await ethers.provider.getCode(escrowAddr)) === "0x") {
    const tx = await factory.connect(deployer).create(tokenAddr, max, projectRecipient, projectFee);
    const receipt = await tx.wait();
    fromBlock = receipt.blockNumber;
    console.log(`escrow deployed in ${tx.hash} at block ${fromBlock}`);
  } else console.log("escrow already deployed");

  const escrow = Escrow.attach(escrowAddr);
  if ((await escrow.token()) !== ethers.getAddress(tokenAddr) || (await escrow.maxAmount()) !== max || (await escrow.projectRecipient()) !== projectRecipient || (await escrow.projectFee()) !== projectFee) throw new Error("Deployed escrow does not match the requested token and cap");
  console.log("\nSDK config:");
  console.log(JSON.stringify({ contract: escrowAddr, token: tokenAddr, chainId: Number(chainId), decimals: Number(decimals), fromBlock }, null, 2));
  console.log("\nVerify the source:");
  console.log(`  npx hardhat verify --network ${network.name} ${factoryAddr}`);
  console.log(`  npx hardhat verify --network ${network.name} ${escrowAddr} ${tokenAddr} ${max}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
