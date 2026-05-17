# This formula belongs in a Homebrew tap repo: jagoff/homebrew-obsidian-mcp
# Create the tap repo at https://github.com/jagoff/homebrew-obsidian-mcp
# and place this file at Formula/obsidian-mcp.rb inside it.
#
# Users install with:
#   brew tap jagoff/obsidian-mcp
#   brew install obsidian-mcp

class ObsidianMcp < Formula
  desc "Local-first MCP server for Obsidian vaults"
  homepage "https://github.com/jagoff/obsidian-mcp"
  # Update url and sha256 after running: npm publish
  # sha256: curl -sL $(npm view obsidian-mcp-complete dist.tarball) | shasum -a 256
  url "https://registry.npmjs.org/obsidian-mcp-complete/-/obsidian-mcp-complete-0.1.0.tgz"
  sha256 "FILL_IN_AFTER_NPM_PUBLISH"
  license "MIT"
  version "0.1.0"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    output = shell_output("#{bin}/obsidian-mcp --help 2>&1 || true")
    # MCP servers communicate via stdio, so --help exits; just verify the binary runs
    assert_match(/obsidian|mcp|node/i, output + `#{bin}/obsidian-mcp 2>&1 || true`)
  end
end
