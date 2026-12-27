import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { State } from "./api.ts";
import { useLook } from "./look.ts";
import { network } from "./network.ts";
import { Page, Panel } from "./ui.tsx";

function Command({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard.writeText(children).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {});
  return <div class="command"><code>{children}</code><button class="text" type="button" onClick={() => void copy()} aria-label={`Copy: ${children}`}>{copied ? "Copied" : "Copy"}</button></div>;
}

const Step = ({ title, children }: { title: string; children: ComponentChildren }) => <li><h2>{title}</h2>{children}</li>;

/** How people connect their own agent. The agent itself reads /skill.md. */
export function Agents({ state }: { state: State }) {
  const simple = useLook().look === "simple";
  const closed = state.paused || !state.funded;
  return (
    <Page title="Let your AI trade" class="prose agents" lead="Connect the AI you already use. It gets its own small wallet, so it can never lose more than you put in.">
      {closed && <p class="hint">Real bets are closed right now. Your AI can already see live prices and practise without money.</p>}
      <Panel>
        <ol>
          <Step title="Get the tool"><p>It is one file that runs on your computer. You need <a href="https://nodejs.org" target="_blank" rel="noopener">Node</a> 22 or newer.</p>
            <a class="solid" href="/duets-agent.mjs" download="duets-agent.mjs">Download the tool</a></Step>
          <Step title="Set it up"><p>Run this in the folder where you saved it. It makes a new wallet for your AI and shows the lines to paste into your AI app's MCP settings.</p>
            <Command>node duets-agent.mjs setup</Command></Step>
          <Step title="Practise"><p>It starts in practice mode, with live prices and no money. Restart your AI app, then ask it something like this.</p>
            <Command>Bitcoin goes up this week. What would a $5 bet on Duets cost and pay?</Command></Step>
          <Step title="Use real money, if you want to"><p>Send {network(state).dollars} and a little ETH on Ink to its wallet, then turn real money on. Put in only what you can afford to lose.</p>
            <Command>node duets-agent.mjs real</Command></Step>
        </ol>
      </Panel>
      <Panel>
        {simple && <h2>Good to know</h2>}
        <dl>
          <dt>What can my AI do?</dt><dd>See every market, ask for a price, buy, watch its bets and close them early.</dd>
          <dt>How much can it spend?</dt><dd>At first $5 a bet and $20 a day. You change that with the "limits" command. The wallet's balance is the hard limit, so keep only a small amount in it.</dd>
          <dt>Who has the key to its wallet?</dt><dd>Only you. It stays in a folder on your computer and is never sent to us. Never give your AI the key to your main wallet.</dd>
          <dt>How do I get my money back?</dt><dd>Run "node duets-agent.mjs withdraw" with your own wallet's address after it.</dd>
          <dt>Will it make money?</dt><dd>Nobody can promise that. An AI can be wrong, and an option can lose everything you spent on it.</dd>
        </dl>
      </Panel>
      <p class="fine">For your AI: <a href="/skill.md" target="_blank">instructions</a>, <a href="/llms.txt" target="_blank">index</a>, <a href="/openapi.json" target="_blank">API</a>. The tool's code is on <a href="https://github.com/Inkduets/ink-duets/tree/main/agent" target="_blank" rel="noopener">GitHub</a>.</p>
    </Page>
  );
}
