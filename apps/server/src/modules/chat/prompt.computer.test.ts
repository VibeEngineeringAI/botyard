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
