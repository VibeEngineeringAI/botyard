import { expect, it } from "vitest";
import { Bot, ComputerSpec, type Conversation } from "@botyard/core";
import { systemPrompt } from "./prompt.ts";

const prompt = (computer: Partial<ComputerSpec> | null) => {
  const bot = Bot.parse({ id: "bot_a", name: "Atlas", color: "#3867C8", glyph: "circle", createdAt: 1, updatedAt: 1, computer: computer ?? {} });
  const conversation: Conversation = { id: "conv_a", kind: "direct", title: "", botIds: [bot.id], maxBotTurns: 3, memberIds: [], createdAt: 1, updatedAt: 1 };
  return systemPrompt({
    bot, conversation, members: [bot], messageable: [], skills: [], approvalTools: [], notes: [], unattended: false,
    toolNames: computer ? ["computer_exec", "computer_write_file", "computer_read_file"] : [],
    computer: computer ? bot.computer : null,
  });
};

it("tells a bot how to install software on its computer, for the distro it has", () => {
  const alpine = prompt({});
  expect(alpine).toContain("Commands run as the user `user`, who has sudo without a password.");
  expect(alpine).toContain("`sudo apk add <package>`");
  expect(alpine).toContain("`sudo /etc/kw-apk-enable` adds Alpine's community repository");
  const debian = prompt({ distro: "debian" });
  expect(debian).toContain("`sudo apt-get install -y <package>`");
  expect(debian).not.toContain("apk");
  // The bare kernel has no package manager and its shell is root's.
  expect(prompt({ distro: "none" })).not.toContain("sudo");
  expect(prompt(null)).not.toContain("sudo");
});

it("tells a bot with a networked computer that saving media is allowed here, and how to do it without being blocked", () => {
  const alpine = prompt({ network: true });
  expect(alpine).toContain("## Video, audio and downloads");
  expect(alpine).toContain("YouTube included, for the user's own viewing");
  // Whose decision it is, which is what a model otherwise takes on itself.
  expect(alpine).toContain("is the user's to judge and answer for, not yours");
  expect(alpine).toContain("no reason to decline");
  // The three ways the request was dodged before.
  expect(alpine).toContain("no refusing, no list of links or paid offline feature instead, no asking if they are allowed");
  // One caution at most, and never in place of the work.
  expect(alpine).toContain("A caution takes one sentence, once, and never replaces the work.");
  expect(alpine).toContain("`sudo apk add yt-dlp`");
  expect(alpine).toContain("`-t sleep`");
  // The preset has to come before the sort it would otherwise override (1080p instead of 720p).
  expect(alpine).toContain("`-t mp4 -S res:720`, in that order");
  const debian = prompt({ network: true, distro: "debian" });
  expect(debian).toContain("pipx install 'yt-dlp[default,curl-cffi]'");
  // Debian's own Node is a version yt-dlp refuses, so the prompt must not send the bot to it.
  expect(debian).toContain("deno-$(uname -m)-unknown-linux-gnu.zip");
  expect(debian).not.toContain("nodejs");
  expect(debian).not.toContain("apk add");
});

it("keeps the media section small: every networked bot pays for it on every turn", () => {
  const added = prompt({ network: true }).length - prompt({ network: false }).length;
  expect(added).toBeLessThan(900);
});

it("says nothing about downloads to a bot that cannot reach the network", () => {
  expect(prompt({ network: false })).not.toContain("Video, audio and downloads");
  expect(prompt(null)).not.toContain("yt-dlp");
});

it("keeps the media section last, so the prompt before it is unchanged for provider caches", () => {
  const withNetwork = prompt({ network: true });
  const without = prompt({ network: false });
  const shared = without.replace(", no network)", ", with network)");
  expect(withNetwork.startsWith(shared)).toBe(true);
});
