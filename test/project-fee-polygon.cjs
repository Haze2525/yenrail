// On Polygon, an escrow for JPYC cannot be deployed from this code without the project's 1 JPYC to the project's
// address. Runs only with the local chain set to Polygon: npm run test:polygon (HARDHAT_CHAIN_ID=137).
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROJECT = "0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f";
const E = (n) => ethers.parseUnits(String(n), 18);

describe("Contract: the project fee is part of the code on Polygon", function () {
  before(async function () {
    if ((await ethers.provider.getNetwork()).chainId !== 137n) this.skip();
    // a token at JPYC's address on this local "Polygon"
    const mock = await (await ethers.getContractFactory("MockToken")).deploy();
    await network.provider.send("hardhat_setCode", [JPYC, await ethers.provider.getCode(mock.target)]);
  });
  const make = (token, recipient, fee) => ethers.getContractFactory("ServiceEscrow").then((F) => F.deploy(token, E(1000000), recipient, fee));

  it("refuses JPYC without the project's fee, or with it going elsewhere", async () => {
    const [, other] = await ethers.getSigners();
    for (const [r, f] of [[ethers.ZeroAddress, 0], [PROJECT, 0], [PROJECT, E(1) - 1n], [other.address, E(1)]]) {
      await expect(make(JPYC, r, f)).to.be.revertedWithCustomError(await ethers.getContractFactory("ServiceEscrow"), "BadParams");
    }
  });

  it("deploys with 1 JPYC (or more) to the project's address", async () => {
    const e = await make(JPYC, PROJECT, E(1));
    expect(await e.projectRecipient()).to.equal(PROJECT);
    expect(await e.projectFee()).to.equal(E(1));
    expect(await (await make(JPYC, PROJECT, E(2))).projectFee()).to.equal(E(2));
  });

  it("leaves other tokens free", async () => {
    const other = await (await ethers.getContractFactory("MockToken")).deploy();
    expect(await (await make(other.target, ethers.ZeroAddress, 0)).projectFee()).to.equal(0n);
  });

  it("the factory makes the same check", async () => {
    const f = await (await ethers.getContractFactory("EscrowFactory")).deploy();
    await expect(f.create(JPYC, E(1000000), ethers.ZeroAddress, 0)).to.be.reverted;
    await f.create(JPYC, E(1000000), PROJECT, E(1));
  });
});
