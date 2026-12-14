// The shop plugins carry their own copy of the PHP client (a plugin must stand alone): each copy is the same file.
const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");

describe("Shop plugins", () => {
  const copies = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "yenrail.php") copies.push(p);
    }
  };
  walk("plugins");

  it("each plugin's yenrail.php is examples/php/yenrail.php", () => {
    expect(copies.length).to.be.at.least(1);
    for (const p of copies) expect(read(p), p).to.equal(read("examples/php/yenrail.php"));
  });

  it("the Rails example's lib/yenrail.rb is examples/ruby/yenrail.rb", () => {
    expect(read("examples/rails/lib/yenrail.rb")).to.equal(read("examples/ruby/yenrail.rb"));
  });

  it("the Laravel and Django examples carry the same clients", () => {
    expect(read("examples/laravel/lib/yenrail.php")).to.equal(read("examples/php/yenrail.php"));
    expect(read("examples/django/shop_pay/yenrail.py")).to.equal(read("examples/python/yenrail.py"));
  });

  it("the WooCommerce plugin ships the SDK it loads, and calls the server through the WordPress HTTP API", () => {
    const dir = "plugins/woocommerce/yenrail-jpyc";
    expect(read(dir + "/assets/yenrail.js")).to.equal(read("sdk/yenrail.js"));
    const php = fs.readdirSync(path.join(ROOT, dir, "includes")).map((f) => read(dir + "/includes/" + f)).join("\n") + read(dir + "/yenrail-jpyc.php");
    expect(php).to.not.match(/\bcurl_/);
    expect(php).to.include("wp_remote_request(");
    const version = /define\('YENRAIL_JPYC_VERSION', '([^']+)'\)/.exec(php)[1];
    expect(php).to.include(" * Version: " + version);
    expect(read(dir + "/readme.txt")).to.include("Stable tag: " + version);
  });

  it("the WooCommerce block script parses and names the gateway's id", () => {
    const js = read("plugins/woocommerce/yenrail-jpyc/assets/blocks.js");
    new Function(js);
    expect(js).to.include("name: 'yenrail_jpyc'");
    expect(read("plugins/woocommerce/yenrail-jpyc/includes/class-yenrail-jpyc-gateway.php")).to.include("$this->id = 'yenrail_jpyc';");
  });
});
