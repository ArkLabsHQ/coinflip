<template>
  <main class="casino-content arcade-content">
    <header v-if="archivedPool" class="casino-page-heading">
      <div>
        <h1>{{ poolId === 'primary' ? 'Main' : poolId === 'direct' ? 'Direct' : 'North' }} archive</h1>
        <p>This pool has closed. You can still check an old wager here.</p>
      </div>
      <a class="casino-link" href="/">Play on Direct →</a>
    </header>
    <nav v-else class="game-strip" aria-label="Choose a game">
      <button v-for="key in menu" :key="key" type="button" :aria-pressed="game === key" :disabled="renewing || !!auto"
        :title="running && !practice && key !== game ? 'Practice ' + games[key].label : undefined"
        :style="{ '--game-color': games[key].color }" @click="chooseGame(key)">
        <GameIcon :game="key" />
        <span>{{ games[key].label }}</span>
      </button>
    </nav>

    <aside v-if="status?.pending && !ticket" class="saved-wager" aria-label="Saved wager">
      <strong>Wager saved</strong>
      <button type="button" class="casino-text-button" aria-label="Copy wager ID" @click="copy(status.pending, 'Wager ID')">
        {{ copied === 'Wager ID copied.' ? 'Copied' : 'Copy wager ID' }}
      </button>
      <p v-if="savedAdmission" class="saved-wager-admission" role="status">
        <strong>Awaiting settlement</strong><span>{{ admissionLabel(savedAdmission) }}</span>
        <button type="button" class="casino-text-button" :disabled="lookupBusy" @click="inspectOrder(savedAdmission.orderTxid)">Check draw proof</button>
      </p>
      <code>{{ status.pending }}</code>
      <p>{{ observing ? 'Checking automatically. You can play in Practice.' : 'Resume to check this wager without placing another.' }}</p>
      <button type="button" class="casino-secondary" :disabled="!!auto || pending || !wallet || flipping" @click="recover">Resume pending wager</button>
    </aside>

    <aside v-if="practice && ticket" class="live-ticket" aria-label="Live wager">
      <GameIcon v-if="ticketGame" :game="ticketGame" />
      <div>
        <strong>Live {{ ticketGame ? games[ticketGame].label : 'wager' }}<template v-if="ticketStake"> · {{ formatAmount(ticketStake) }} sats</template></strong>
        <div class="ticket-status" role="status">
          <template v-if="ticket.draw">{{ outcomeLabel(ticket.draw.code, ticket.draw.roll, ticket.draw.variant) }} · Settling wager</template>
          <template v-else-if="!ticket.result">{{ progress }} <RoundClock :started="ticket.started" /></template>
          <template v-else-if="ticket.result.receipt">
            {{ receiptOutcome(ticket.result.receipt) }} ·
            <b :class="ticket.result.receipt.payoutSats ? 'win-text' : 'loss-text'">
              {{ verdict(ticket.result.receipt.payoutSats - ticket.result.receipt.stakeSats) }} sats
            </b>
          </template>
          <template v-else>{{ ticket.result.error ? 'Check live wager' : 'Stake returned' }}</template>
        </div>
      </div>
      <button type="button" class="casino-text-button" :disabled="!!auto" @click="viewTicket">{{ ticket.result?.receipt ? 'View result' : 'View live' }}</button>
    </aside>

    <div v-if="!archivedPool || ticket" class="game-desk" :data-table="game" :data-mode="practice ? 'practice' : 'live'" :style="{ '--accent': current.color }">
      <section class="game-theatre" aria-labelledby="game-title">
        <header class="theatre-top">
          <div class="game-title-line">
            <h1 id="game-title">{{ current.title }}</h1>
            <span class="mode-badge">{{ practice ? 'Practice' : 'Live' }}</span>
          </div>
          <div class="table-actions">
            <div class="draw-source"><span class="casino-dot" :class="{ 'is-live': practice ? !!practiceResult : liveReady }"></span>{{ practice ? 'drand evmnet' : liveReady ? `drand ${liveChain}` : status?.settlementDelayed ? 'Delayed' : livePaused ? 'Paused' : !status && !statusError ? 'Connecting…' : 'Offline' }}</div>
            <button v-if="game === 'coin'" type="button" class="casino-secondary duel-trigger" aria-haspopup="dialog"
              :aria-expanded="showDuel" :disabled="!!auto" @click="duelOpen = true">Challenge a friend</button>
          </div>
        </header>
        <ArcadeStage :key="game" :game="game" :spinning="flipping && !pendingDraw" :waiting="!practice && waiting"
          :code="code" :variant="variant" :roll="pendingDraw?.roll ?? outcome?.roll" :won="outcome && outcome.payout > 0" />
        <div class="casino-result" role="status" aria-live="polite" aria-atomic="true"
          :data-result="outcome ? outcome.net > 0 ? 'win' : outcome.net < 0 ? 'loss' : 'even' : undefined"
          :data-practice-round="practice && drawingPractice ? practiceDraw?.round : undefined">
          <template v-if="pendingDraw">
            <strong>{{ outcomeLabel(pendingDraw.code, pendingDraw.roll, pendingDraw.variant) }}</strong>
            <span>{{ pendingDraw.payoutSats ? formatAmount(pendingDraw.payoutSats) + ' sats pending' : 'Loss expected · settling' }}</span>
          </template>
          <template v-else-if="flipping">
            <i class="draw-pulse" aria-hidden="true"></i>
            <strong v-if="practice && practiceDraw">Draw {{ formatAmount(practiceDraw.round) }}…</strong>
            <strong v-else>{{ progress || 'Checking result…' }}</strong>
            <RoundClock v-if="!practice && ticket" :started="ticket.started" />
          </template>
          <template v-else-if="practice && practiceDraw?.state === 'unavailable'">
            <span>Couldn’t verify draw {{ formatAmount(practiceDraw.round) }}</span>
            <button type="button" class="casino-text-button" @click="cancelPracticeDraw">Dismiss</button>
          </template>
          <span v-else-if="!practice && recovered">{{ recovered }}</span>
          <template v-else-if="outcome">
            <strong>{{ outcomeLabel(outcome.code, outcome.roll, variant) }}</strong>
            <span class="verdict">{{ verdict(outcome.net) }} {{ practice ? 'practice sats' : 'sats' }}</span>
            <a v-if="practice && practiceResult" class="draw-proof-link" :data-practice-verified="practiceResult.round"
              :href="practiceResult.proofUrl" target="_blank" rel="noopener noreferrer"
              :aria-label="'Open verified evmnet draw ' + practiceResult.round + ' in a new tab'">✓ {{ formatAmount(practiceResult.round) }} ↗</a>
          </template>
          <span v-else>{{ instructions }}</span>
        </div>
        <div class="session-bar" :aria-label="(practice ? 'Practice' : 'Live') + ' session'" role="group">
          <div>
            <span>Session P&amp;L</span>
            <b :class="tone(stats.net)">{{ signed(stats.net) }} <small>sats</small></b>
          </div>
          <div>
            <span>{{ stats.rounds === 1 ? '1 round' : formatAmount(stats.rounds) + ' rounds' }}</span>
            <b>{{ stats.wins }}W <i>·</i> {{ stats.losses }}L</b>
          </div>
          <div>
            <span>Streak</span>
            <b :class="tone(stats.streak)">{{ streakText }}</b>
          </div>
          <button type="button" class="reset-session" :disabled="!stats.rounds || !!auto || flipping"
            :aria-label="'Reset ' + (practice ? 'practice' : 'live') + ' session'" title="Reset session" @click="session.reset(practice)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10a8 8 0 1 1 1 7M4 4v6h6" /></svg>
          </button>
        </div>
      </section>

      <section class="casino-controls game-wager" aria-label="Wager controls">
        <div class="casino-toggle" role="group" aria-label="Play mode">
          <button type="button" aria-label="Live" :aria-pressed="!practice" :disabled="renewing || !!auto || !canViewLive" @click="setPractice(false)">Live<small>Wallet sats</small></button>
          <button type="button" aria-label="Practice" :aria-pressed="practice" :disabled="renewing || !!auto" @click="setPractice(true)">Practice<small>No sats spent</small></button>
        </div>
        <div v-if="status && livePaused" class="live-pause">
          <div role="status">
            <strong>{{ status.savedVault === 'unconfigured' ? 'Waiting for pool funding' : 'Live wagers paused' }}</strong>
            <p v-if="status.savedVault">Your wallet can still check earlier wagers in the saved vault on Arkade.<template v-if="status.draw"> Round {{ formatAmount(status.draw.round) }} belongs to that vault.</template></p>
            <p v-else-if="status.settlementDelayed && status.draw">All six games in this pool share one vault. Round {{ formatAmount(status.draw.round) }} still needs to settle.</p>
            <p v-if="!status.savedVault && status.settlementDelayed && status.reason">{{ status.reason }}</p>
            <p v-if="!status.savedVault && status.admissionPause === 'recovery-only'">This pool stays open for recovery. Unadmitted orders can be refunded after their deadline.</p>
            <p v-else-if="status.admissionPause === 'keeper-delayed' && !status.settlementDelayed">This pool is catching up. Wagers reopen automatically. You can still check your tickets.</p>
            <p v-else-if="status.admissionPause === 'unsupported-proof' && !status.settlementDelayed">The operator could not verify the {{ liveChain }} signature. Unadmitted orders can be refunded after their deadline.</p>
          </div>
          <div v-if="recoveryReview" class="pool-alternative">
            <a class="casino-link" :href="poolLink(recoveryReview.id, '/', game)">Review {{ recoveryReview.id === 'primary' ? 'Main' : recoveryReview.id }} pool →</a>
          </div>
          <div v-else-if="alternative" class="pool-alternative">
            <a class="casino-link" :href="poolLink(alternative.id, '/', game)">Review {{ alternative.id === 'primary' ? 'Main' : alternative.id }} pool →</a>
            <p>Same house edge · up to {{ formatAmount(alternative.limit) }} sats for this pick. Review your selection there. Existing wagers stay here.</p>
          </div>
          <div class="live-pause-actions">
            <RouterLink class="casino-link" to="/pool">View pool</RouterLink>
            <button type="button" class="casino-text-button" :disabled="checkingLive" @click="checkLive">{{ checkingLive ? 'Checking…' : 'Check again' }}</button>
          </div>
        </div>
        <div v-else-if="recoveryReview" class="live-pause">
          <strong role="status">Live table unavailable</strong>
          <div class="live-pause-actions">
            <a class="casino-link" :href="poolLink(recoveryReview.id, '/', game)">Review {{ recoveryReview.id === 'primary' ? 'Main' : recoveryReview.id }} pool →</a>
            <button type="button" class="casino-text-button" :disabled="checkingLive" @click="checkLive">{{ checkingLive ? 'Checking…' : 'Retry' }}</button>
          </div>
        </div>
        <form class="casino-form" @submit.prevent="submit">
          <CoveragePicker v-if="game === 'slots' || game === 'wheel' || game === 'lottery'"
            v-model="coverage[game]" :game="game" :edge="edge" :disabled="locked" />
          <fieldset v-if="game === 'coin'" class="casino-fieldset" :disabled="locked">
            <legend>Choose a side</legend>
            <div class="casino-side-buttons">
              <label v-for="face in faces" :key="face.id" :class="{ chosen: side === face.id }">
                <input v-model="side" type="radio" name="coin-side" :value="face.id" />
                {{ face.label }}
              </label>
            </div>
          </fieldset>
          <fieldset v-else-if="game === 'dice' || game === 'rocket'" class="casino-fieldset target-picker" :disabled="locked">
            <legend>{{ game === 'dice' ? 'Roll under' : 'Target multiplier' }}
              <output for="win-steps">{{ game === 'dice' ? chances + 1 : formatRate(rate) }}</output>
            </legend>
            <input id="win-steps" v-model.number="chances" type="range" min="1" :max="maxChances" step="1"
              :aria-label="game === 'dice' ? 'Winning rolls' : 'Winning outcomes'" :aria-valuetext="formatChance(chances) + ' chance'" />
            <div class="range-ticks"><span>Higher payout</span><span>Better odds</span></div>
            <div class="rate-presets" role="group" aria-label="Multiplier presets">
              <button v-for="n in [4, 8, 16, 32]" :key="n" type="button" :aria-pressed="chances === n"
                @click="chances = n">{{ formatRate(multiplier(n)) }}</button>
            </div>
          </fieldset>
          <fieldset v-else-if="game === 'wheel'" class="casino-fieldset pocket-picker" :disabled="locked">
            <legend>{{ variant ? 'Starting pocket' : 'Choose a pocket' }}</legend>
            <div class="pockets">
              <button v-for="n in 8" :key="n" type="button" :aria-pressed="wheel === n"
                :class="{ covered: variant && variantCovers(variant, n - 1) }" @click="wheel = n">{{ n }}</button>
            </div>
          </fieldset>
          <div v-else-if="game === 'lottery'" class="lotto-choice">
            <label for="lucky-ball">{{ variant ? 'Starting ball' : 'Your number' }}</label>
            <div><select id="lucky-ball" v-model.number="ball" :disabled="locked">
              <option v-for="n in 64" :key="n" :value="n">{{ n }}</option>
            </select>
            <button type="button" class="casino-secondary" :disabled="locked" @click="quickPick">Quick pick</button></div>
          </div>
          <p v-else class="slot-paytable">{{ wagerLabel(code, variant) }} · {{ quote.wins }} of 64 lines win</p>

          <div class="stake-stack">
            <div><label for="beacon-wager">Stake</label>
              <small v-if="!practice && maximum !== undefined && maximum < minimum">Live stake unavailable</small>
              <small v-else-if="!practice && maximum !== undefined">{{ formatAmount(minimum) }}–{{ formatAmount(maximum) }} sats</small>
            </div>
            <div class="casino-amount">
              <input id="beacon-wager" v-model="stake" inputmode="numeric" autocomplete="off" :disabled="locked"
                :aria-describedby="capacityNotice ? 'wager-capacity' : undefined" />
              <span>sats</span>
              <div class="casino-amount-actions">
                <button type="button" :disabled="adjustmentDisabled" @click="adjust(0.5)">½</button>
                <button type="button" :disabled="adjustmentDisabled" @click="adjust(2)">2×</button>
                <button type="button" :disabled="maxNow === undefined || maxNow < minimum || locked" @click="stake = String(maxNow)">Max</button>
              </div>
            </div>
            <div v-if="capacityNotice" class="stake-capacity">
              <p id="wager-capacity" class="casino-message" role="status">{{ capacityNotice.message }}</p>
              <button v-if="capacityNotice.wins !== undefined" type="button" class="casino-text-button"
                @click="chances = capacityNotice.wins">{{ 'Use ' + formatRate(multiplier(capacityNotice.wins)) }}</button>
              <RouterLink v-else-if="capacityNotice.poolLink" class="casino-link" to="/pool">View liquidity pool</RouterLink>
              <a v-if="capacityReview" class="casino-link" :href="poolLink(capacityReview.id, '/', game)">
                Review {{ capacityReview.id === 'primary' ? 'Main' : capacityReview.id }} pool →
              </a>
            </div>
          </div>
          <dl class="wager-summary">
            <div><dt>Win chance</dt><dd>{{ formatChance(quote.wins) }}</dd></div>
            <div><dt>Multiplier</dt><dd>{{ formatRate(rate) }}</dd></div>
            <div class="casino-payout"><dt>Payout if you win</dt><dd><strong>{{ gross === undefined ? '—' : formatAmount(gross) }}</strong> sats</dd></div>
          </dl>
          <div v-if="auto" class="auto-running">
            <div role="status">
              <strong>Autoplay · {{ auto.rounds }}/{{ auto.limits.rounds }} settled</strong>
              <span :class="tone(auto.net)">{{ signed(auto.net) }} sats</span>
            </div>
            <button type="button" class="stop-auto" @click="stopAuto()">Stop autoplay</button>
          </div>
          <div v-else-if="!autoOpen" class="play-actions">
            <button type="submit" class="casino-primary" :class="{ 'is-playing': flipping }" :disabled="button.disabled">{{ button.label }}</button>
            <button ref="autoButton" type="button" class="auto-button" :disabled="locked || !validStake || !!status?.pending && !practice"
              @click="autoOpen = true">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 2 4 4-4 4M19 6H8a5 5 0 0 0-5 5m6 11-4-4 4-4m-4 4h11a5 5 0 0 0 5-5"/></svg>
              Autoplay
            </button>
          </div>
        </form>
        <AutoplayDialog v-if="autoOpen" :practice="practice" :game="current.title" :pick="wagerLabel(code, variant)"
          :stake="validStake ?? 0" :blocked="autoBlock" @close="closeAuto" @start="beginAuto" />
        <p v-else-if="autoMessage" class="autoplay-note" role="status">Autoplay ended · {{ autoMessage }}<template v-if="flipping"> Current round still in play.</template></p>

        <WalletRenewal v-if="wallet && !practice" :wallet="wallet" :needed="needsRenewal" :minimum-sats="renewalMinimum"
          :disabled="!!auto || flipping || pending || !!status?.pending || !!status?.liquidityPending" @busy="renewing = $event" @renewed="afterRenewal" />
        <div v-if="fundedTicket || nextPool" class="wager-tracking">
          <div class="tracking-line">
            <span v-if="!fundedTicket">This pool is settling</span>
            <button v-else type="button" class="casino-text-button" aria-label="Copy wager ID"
              @click="copy(fundedTicket.orderTxid, 'Wager ID')">{{ copied === 'Wager ID copied.' ? 'Copied' : 'Copy wager ID' }}</button>
            <a v-if="nextPool" class="casino-link" :data-review-pool="nextPool.id" :href="poolLink(nextPool.id, '/', game)"
              target="_blank" rel="noopener noreferrer" aria-describedby="pool-tab-note">
              Review {{ nextPool.id === 'primary' ? 'Main' : nextPool.id[0].toUpperCase() + nextPool.id.slice(1) }} pool ↗
            </a>
            <span v-else-if="!auto">Practice is still available</span>
          </div>
          <code v-if="fundedTicket && copied.startsWith('Copy unavailable')">{{ fundedTicket.orderTxid }}</code>
          <p id="pool-tab-note" role="status">
            <template v-if="fundedTicket">{{ pendingDraw ? 'Settling wager.' : 'Wager saved.' }} {{ nextPool ? 'The other pool opens in a new tab.' : 'Your receipt will appear here.' }}</template>
            <template v-else-if="directAdmission">Opens a new tab. Your stake stays in your wallet until admission.</template>
            <template v-else>Opens a new tab. Unfilled wagers here are refundable after 45 seconds.</template>
          </p>
        </div>
        <p v-else-if="auto" class="casino-muted casino-form-note">Fixed stake · Stop before the next round.</p>
        <p v-else-if="!practice && running" class="casino-muted casino-form-note">You can play in Practice while you wait.</p>
        <p v-else-if="!practice && actionError" class="casino-message is-error" role="alert">{{ actionError }}</p>
        <p v-else-if="!practice && statusError" class="casino-message is-error" role="status">
          {{ statusError }}
          <button type="button" class="casino-text-button" @click="refresh">Retry</button>
        </p>

        <p v-else-if="!practice && button.label === 'Adjust stake'" class="casino-message" role="status">Your wallet can’t fund this amount. Use Max or choose a different stake.</p>
        <p v-else-if="!practice && !livePaused && status?.reason" class="casino-message" role="status">{{ status.reason }}</p>
        <p v-else-if="!practice && !livePaused && status?.busy" class="casino-message" role="status">This pool is settling. {{ directAdmission ? 'Your stake stays in your wallet until admission.' : 'Unfilled wagers are refundable after 45 seconds.' }}</p>
        <p v-else-if="!autoOpen && !practice && !capacityNotice && directAdmission" class="casino-muted casino-form-note">One transaction funds and admits your wager.</p>
        <p v-else-if="!autoOpen && !capacityNotice" class="casino-muted casino-form-note">{{ practice ? 'Live evmnet draws. Practice spends no sats.' : 'Gross payout includes your stake.' }}</p>
        <p v-if="practice && statusError && !recoveryReview" class="casino-message" role="status">
          Live table unavailable.
          <button type="button" class="casino-text-button" @click="refresh">Retry</button>
        </p>
        <p v-else-if="practice && status && !livePaused && !status.available && status.reason" class="casino-muted">{{ status.reason }}</p>
      </section>
    </div>

    <section class="casino-ledger" aria-labelledby="receipt-heading">
      <div class="casino-section-heading">
        <div>
          <h2 id="receipt-heading">Recent plays</h2>
          <p v-if="personal">Up to 12 completed wagers from this wallet and browser. Each result is checked against Arkade.</p>
          <p v-else>Your browser checks each draw and payout calculation. Open a receipt to verify settlement with Arkade.</p>
        </div>
        <RouterLink class="casino-link" to="/how-it-works">How verification works</RouterLink>
      </div>
      <div v-if="wallet" class="casino-toggle history-mode" role="group" aria-label="Wager history">
        <button type="button" :aria-pressed="!personal" @click="personal = false">All plays</button>
        <button type="button" :aria-pressed="personal" @click="personal = true">Your wagers</button>
      </div>
      <div v-if="receipts.length" ref="receiptList" class="casino-receipts">
        <details v-for="(item, position) in receipts" :key="`${personal}:${item.orderTxid}:${item.slot}`"
          :open="(personal ? position === 0 : item === lastReceipt || item === lookedUp) || undefined">
          <summary>
            <GameIcon :game="iconOf(item)" />
            <span><strong>{{ games[iconOf(item)].label }} <span class="receipt-outcome">{{ receiptOutcome(item) }}</span></strong><small>Round {{ formatAmount(item.round) }}</small></span>
            <span class="casino-receipt-stake"><small>Stake</small>{{ formatAmount(item.stakeSats) }} sats</span>
            <span class="casino-receipt-payout">
              <small>{{ item === lookedUp && !wallet && (proofResult?.receipt !== item || !proofResult.evidence) ? 'Draw payout' : 'Payout' }}</small>
              {{ formatAmount(item.payoutSats) }} sats
            </span>
          </summary>
          <dl class="casino-proof">
            <div><dt>Selection</dt><dd>{{ wagerLabel(item.code, receiptVariant(item)) }}</dd></div>
            <div v-if="receiptVariant(item)"><dt>Winning draws</dt><dd>1–{{ item.code - 64 }} of 64</dd></div>
            <div><dt>Draw</dt><dd>{{ item.roll + 1 }} of 64</dd></div>
            <div><dt>Beacon</dt><dd><a class="casino-link" :href="drandProofUrl(item.round, item.drand)"
              target="_blank" rel="noopener noreferrer">drand {{ drandLabel(item.drand) }} ↗</a></dd></div>
            <div><dt>House edge</dt><dd>{{ item.edgeBps / 100 }}%</dd></div>
            <div><dt>Batch slot</dt><dd>{{ item.slot + 1 }}</dd></div>
            <div v-for="field in proofFields(item)" :key="field.label">
              <dt>{{ field.label }}</dt>
              <dd><code>{{ field.value }}</code><button type="button" class="casino-text-button" :aria-label="`Copy ${field.label.toLowerCase()}`" @click="copy(field.value, field.label)">Copy</button></dd>
            </div>
          </dl>
          <div class="casino-proof-action">
            <button type="button" class="casino-text-button" :disabled="proofResult?.receipt === item && proofResult.checking"
              @click="verifyProof(item)">Verify settlement</button>
            <button type="button" class="casino-text-button" @click="copyReceiptLink(item.orderTxid)">Copy receipt link</button>
            <span v-if="proofResult && proofResult.receipt === item" aria-live="polite">{{ proofResult.label }}</span>
          </div>
          <SettlementTimeline v-if="proofResult?.receipt === item && proofResult.evidence" :evidence="proofResult.evidence" />
        </details>
      </div>
      <template v-if="personal">
        <div v-for="refund in refunds" :key="refund.orderTxid" class="history-refund">
          <strong>Stake returned</strong>
          <code>{{ refund.orderTxid.slice(0, 8) }}…{{ refund.orderTxid.slice(-6) }}</code>
          <button type="button" class="casino-text-button" @click="copy(refund.orderTxid, 'Wager ID')">Copy ID</button>
        </div>
        <p v-if="historyBusy" role="status" class="casino-empty">Checking indexed receipts…</p>
        <p v-else-if="historyFailed" role="status" class="casino-empty">
          Some wagers couldn’t be verified.
          <button type="button" class="casino-text-button" @click="retryHistory">Retry</button>
        </p>
        <p v-else-if="!receipts.length && !refunds.length" class="casino-empty">Your completed live wagers will appear here.</p>
        <button v-if="more && !historyBusy" type="button" class="casino-secondary history-more" @click="showMore">Show older wagers</button>
      </template>
      <p v-else-if="feedPhase !== 'ready'" class="casino-muted" role="status">
        {{ feedPhase === 'checking' ? 'Checking recent draws…' : 'Recent draws could not be checked. Retrying on refresh.' }}
      </p>
      <p v-else-if="!receipts.length" class="casino-empty">Verified draws will appear here with their round and transaction details.</p>
      <p v-if="copied" class="casino-muted casino-copy-status" aria-live="polite">{{ copied }}</p>
      <details ref="lookupPanel" v-show="!personal" class="casino-lookup" @toggle="lookupExpanded = !!lookupPanel?.open">
        <summary>Find a receipt by transaction ID</summary>
        <form @submit.prevent="lookup()">
          <label for="wager-lookup">Wager transaction ID</label>
          <input id="wager-lookup" v-model="lookupInput" autocomplete="off" spellcheck="false" :disabled="lookupBusy && !!wallet" />
          <button type="submit" class="casino-secondary" :disabled="lookupBusy || !lookupInput.trim()">{{ lookupBusy ? 'Looking up…' : 'Find receipt' }}</button>
        </form>
        <p v-if="lookupMessage" class="casino-message" :class="{ 'is-error': lookupFailed }" role="status">{{ lookupMessage }}</p>
        <button v-if="lookedUp" type="button" class="casino-text-button" @click="viewReceipt">View receipt</button>
        <button v-if="timeline" type="button" class="casino-text-button" @click="copyReceiptLink(lookupInput)">Copy receipt link</button>
        <WagerTimeline v-if="timeline" :timeline="timeline" :proof="roundProof" :settlement="receiptDraw"
          :stale="receiptHeadChanged" @retry-proof="proofRetry++" />
        <template v-if="timeline && receiptDraw && inspectedVault?.renewal">
          <PendingIndexCheck v-if="!wallet && pendingAdmission && inspectedVault.evidence"
            :admission="pendingAdmission" :timeline="timeline" :evidence="inspectedVault.evidence" />
          <VaultRenewal :renewal="inspectedVault.renewal" />
        </template>
      </details>
    </section>
    <CoinDuel v-if="showDuel" :initial-side="side === 'heads' ? 0 : 1" @close="closeDuel" />
  </main>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, onMounted, watch, ref, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import { canReviewRecovery, otherPoolsKey, openPoolFor, usePoolReview } from '@/services/otherPools'
import { archivedPool, poolId, poolLink } from '@/services/arcadeLane'
import { formatAmount, needsCoinRenewal, parseSats, useBeaconTable } from '@/composables/useBeaconTable'
import { useRecentPlays } from '@/composables/useRecentPlays'
import { useWagerHistory } from '@/composables/useWagerHistory'
import { useArcadeTicket } from '@/composables/useArcadeTicket'
import { useAutoplay } from '@/composables/useAutoplay'
import type { AutoplayLimits } from '@/services/autoplay'
import AutoplayDialog from '@/components/arcade/AutoplayDialog.vue'
import type { BeaconAdmission, FlipReceipt } from '@/services/beaconTable'
import RoundClock from '@/components/arcade/RoundClock.vue'
import { useSettlementCheck } from '@/composables/useSettlementCheck'
import SettlementTimeline from '@/components/arcade/SettlementTimeline.vue'
import { lookupBeaconReceipt, ReceiptLookupUnavailable, UnverifiedReceipt, type SettledReceiptLookup, type WagerTimelineData } from '@/services/beaconReceiptLookup'
import { usePracticeDraw } from '@/composables/usePracticeDraw'
import { drandLabel, drandProofUrl } from '@/services/drandChain'
import { useWagerProof } from '@/composables/useWagerProof'
import { tableWagerEquity } from '@/services/arcadeOdds'
import PendingIndexCheck from '@/components/arcade/PendingIndexCheck.vue'
import VaultRenewal from '@/components/arcade/VaultRenewal.vue'
import WagerTimeline from '@/components/arcade/WagerTimeline.vue'
import {
  beaconStakeCapacity, gameForBet, maxBeaconFundingStake, maxBeaconStake, quoteBeaconBet, sameFlipReceipt, selectBeaconFunding,
  sameVariant, ticketVariant, variantCode, variantCovers, type ArcadeGame, type ArcadeVariant,
} from 'arkade-coinflip/beacon-market'
import ArcadeStage from '@/components/arcade/ArcadeStage.vue'
import CoveragePicker from '@/components/arcade/CoveragePicker.vue'
import GameIcon from '@/components/arcade/GameIcon.vue'
import { games, menu, formatChance, formatRate, iconOf, wagerLabel, outcomeLabel } from '@/components/arcade/games'

type Side = 'heads' | 'tails'

const CoinDuel = defineAsyncComponent(() => import('@/components/arcade/CoinDuel.vue'))
const WalletRenewal = defineAsyncComponent(() => import('@/components/arcade/WalletRenewal.vue'))

const emit = defineEmits<{ 'open-wallet': [] }>()
const router = useRouter()
const duelOpen = ref(false)
const showDuel = computed(() => {
  const { duel } = router.currentRoute.value.query
  return duelOpen.value || (typeof duel === 'string' && /^[a-f0-9]{32}$/.test(duel))
})
function closeDuel() {
  duelOpen.value = false
  const { query: { duel, ...query }, hash } = router.currentRoute.value
  if (duel !== undefined) void router.replace({ query, hash })
}
const table = useBeaconTable()
const {
  status, statusError, actionError, pending, progress, initialized, wallet, balance, lastReceipt,
  refresh, afterRenewal, copied, copy, connect,
} = table
const { ticket, running, waiting, observing, admission, run, dismiss, session } = useArcadeTicket(table)
const savedAdmission = computed(() => admission.value?.orderTxid === status.value?.pending ? admission.value : undefined)
function admissionLabel(details: BeaconAdmission) {
  const game = details.variant?.game ?? gameForBet(details.code)
  const pick = game === 'coin' || details.variant ? ' · Pick ' + wagerLabel(details.code, details.variant) : ''
  return games[game].label + pick + ' · ' + formatAmount(details.stakeSats) + ' sats · Round ' + formatAmount(details.round)
}
const ticketGame = computed(() => {
  const active = ticket.value
  if (active?.result?.receipt) return iconOf(active.result.receipt)
  if (active?.draw) return active.draw.variant?.game ?? gameForBet(active.draw.code)
  if (active?.selection) return active.selection.variant?.game ?? gameForBet(active.selection.code)
  return undefined
})
const ticketStake = computed(() => ticket.value?.result?.receipt?.stakeSats ?? ticket.value?.draw?.stakeSats ?? ticket.value?.selection?.stake)
const faces = [{ id: 'heads', label: 'Heads' }, { id: 'tails', label: 'Tails' }] as const
function gameFromQuery(value: unknown): ArcadeGame {
  return typeof value === 'string' && menu.includes(value as ArcadeGame) ? value as ArcadeGame : 'slots'
}
const game = ref(gameFromQuery(router.currentRoute.value.query.game ?? (showDuel.value ? 'coin' : 'slots')))
const current = computed(() => games[game.value])
const preferredPractice = ref<boolean>()
const livePaused = computed(() => !!(status.value?.settlementDelayed || status.value?.admissionPause))
const liveReady = computed(() => !!status.value?.available && !livePaused.value && !statusError.value)
const directAdmission = computed(() => status.value?.receiptVault?.beacon?.directAdmission === 1)
const liveChain = computed(() => drandLabel(status.value?.receiptVault?.beacon?.drand))
const canViewLive = computed(() => liveReady.value || !!((status.value?.settlementDelayed && !status.value.savedVault) || status.value?.pending || ticket.value || lastReceipt.value || recovered.value || actionError.value))
const practice = computed({
  get: () => !canViewLive.value || (preferredPractice.value ?? !(status.value?.pending || ticket.value)),
  set: (value: boolean) => { preferredPractice.value = value },
})
const {
  draw: practiceDraw, pending: drawingPractice, result: practiceResult,
  play: drawPractice, reset: cancelPracticeDraw,
} = usePracticeDraw()
const practiceStake = ref(0)
const stats = computed(() => practice.value ? session.practice.value : session.live.value)
const signed = (amount: number) => (amount < 0 ? '−' : amount > 0 ? '+' : '') + formatAmount(Math.abs(amount))
const tone = (amount: number) => amount < 0 ? 'loss-text' : amount > 0 ? 'win-text' : ''
const verdict = (net: number) => (net < 0 ? 'You lost ' : net > 0 ? 'You won ' : 'Even ') + formatAmount(Math.abs(net))
const streakText = computed(() => {
  const n = stats.value.streak
  if (!n) return '—'
  return Math.abs(n) + (n > 0 ? (n === 1 ? ' win' : ' wins') : (n === -1 ? ' loss' : ' losses'))
})
const recovered = ref('')
const checkingLive = ref(false)

async function checkLive() {
  if (checkingLive.value) return
  checkingLive.value = true
  try { await refresh() } finally { checkingLive.value = false }
}
const lookedUpReport = shallowRef<SettledReceiptLookup>()
const lookedUp = computed(() => lookedUpReport.value?.receipt)
const { proofResult, verifyProof, resetProof, showSettlement } = useSettlementCheck(wallet, status, lookedUpReport)
const receiptList = ref<HTMLElement>()
const lookupInput = ref('')
const lookupBusy = ref(false)
const lookupMessage = ref('')
const lookupFailed = ref(false)
const side = ref<Side>('heads')
const stake = ref('500')
const wheel = ref(3)
const ball = ref(7)
const defaultWins = { slots: 4, wheel: 8, lottery: 1 }
// A 500-sat wager at 3.96× fits either opening Direct vault's 2,000-sat loss limit.
const coverage = ref(poolId === 'paired' || poolId === 'elastic' ? { slots: 16, wheel: 16, lottery: 16 } : { ...defaultWins })
const variant = computed<ArcadeVariant | undefined>(() => {
  const kind = game.value
  if (kind !== 'slots' && kind !== 'wheel' && kind !== 'lottery') return
  const wins = coverage.value[kind]
  if (wins === defaultWins[kind]) return
  const start = kind === 'wheel' ? wheel.value - 1 : kind === 'lottery' ? ball.value - 1 : 0
  return { game: kind, wins, start }
})
const receiptVariant = (receipt: FlipReceipt) => ticketVariant(receipt.code, receipt.ticketHex)
const receiptOutcome = (receipt: FlipReceipt) => outcomeLabel(receipt.code, receipt.roll, receiptVariant(receipt))
const dice = ref(24)
const rocket = ref(16)
const edge = computed(() => status.value?.shareAssetId ? status.value.edgeBps : 100)
const maxChances = computed(() => Math.ceil((10000 - edge.value) * 64 / 10000) - 1)
const chances = computed({
  get: () => Math.min(game.value === 'dice' ? dice.value : rocket.value, maxChances.value),
  set: (value: number) => { if (game.value === 'dice') dice.value = value; else rocket.value = value },
})
const code = computed(() => {
  if (variant.value) return variantCode(variant.value)
  switch (game.value) {
    case 'coin': return side.value === 'heads' ? 0 : 1
    case 'slots': return 2
    case 'wheel': return 7 + wheel.value
    case 'dice': return 64 + chances.value
    case 'lottery': return 127 + ball.value
    default: return 192 + chances.value
  }
})
const validStake = computed(() => parseSats(stake.value))
const minimum = computed(() => practice.value ? 1 : status.value?.minStakeSats ?? 500)
const maximum = computed(() => {
  if (practice.value) return 1_000_000
  const table = status.value
  if (!table) return undefined
  const nav = tableWagerEquity(table, code.value, edge.value)
  return table.maxStakeBps ? maxBeaconStake(nav, table.maxStakeBps, code.value, edge.value) : table.maxStakeSats
})
const freshFunding = computed(() => status.value?.funding?.fresh.map(value => ({ value })))
const canFund = computed(() => !freshFunding.value || (validStake.value !== undefined &&
  selectBeaconFunding(freshFunding.value, validStake.value, directAdmission.value).length > 0))
const maxNow = computed(() => {
  const cap = maximum.value
  const fresh = status.value?.funding?.fresh
  return practice.value || cap === undefined || !fresh ? cap : maxBeaconFundingStake(fresh, cap, directAdmission.value)
})
const quote = computed(() => quoteBeaconBet(1, code.value, edge.value))
const multiplier = (wins: number) => 64 * (10000 - edge.value) / (10000 * wins)
const rate = computed(() => multiplier(quote.value.wins))
const gross = computed(() => {
  const wager = validStake.value
  if (wager === undefined || wager < minimum.value || maximum.value === undefined || wager > maximum.value) return undefined
  const value = quoteBeaconBet(wager, code.value, edge.value).payoutSats
  return value > wager ? value : undefined
})
const flipping = computed(() => practice.value ? drawingPractice.value : running.value)
const renewing = ref(false)
const needsRenewal = computed(() => !practice.value && !livePaused.value && !!gross.value && !canFund.value &&
  needsCoinRenewal(status.value?.funding, validStake.value, true))
const renewalMinimum = computed(() => {
  const wager = validStake.value ?? 0
  return status.value?.funding?.renewable.some(value => value === wager) ? wager : wager + 330
})
const autoOpen = ref(false)
const autoButton = ref<HTMLButtonElement>()
const walletOpen = inject('walletOpen', ref(false))
const { active: auto, start: startAuto, stop: stopAuto, message: autoMessage } = useAutoplay(playRound, () => autoBlock.value)
const locked = computed(() => !!auto.value || flipping.value || (!practice.value && pending.value) || renewing.value)
const pools = inject(otherPoolsKey, {})
const reviewPool = usePoolReview(pools, status)
const reviewConflict = computed(() => locked.value || pending.value || ticket.value || status.value?.pending ||
  status.value?.liquidityPending || lookupBusy.value || lookupInput.value.trim() || lastReceipt.value ||
  actionError.value || recovered.value || showDuel.value || router.currentRoute.value.hash)
const recoveryReview = computed(() => {
  if (reviewConflict.value || !canReviewRecovery(status.value, !!statusError.value, initialized.value, !!wallet.value)) return
  return reviewPool({ code: code.value, stake: validStake.value })
})
const capacityReview = computed(() => {
  const market = status.value
  const wager = validStake.value
  const cap = maximum.value
  if (practice.value || !liveReady.value || !market?.receiptVault || market.busy || reviewConflict.value ||
      wager === undefined || wager < minimum.value || cap === undefined || wager <= cap) return
  return reviewPool({ code: code.value, stake: wager })
})
const alternative = computed(() => status.value && status.value.admissionPause !== 'recovery-only' &&
  !locked.value && !pending.value && !statusError.value
  ? openPoolFor(pools, status.value, code.value, validStake.value) : undefined)
const adjustmentDisabled = computed(() => locked.value || !validStake.value ||
  maximum.value === undefined || maximum.value < minimum.value)
const capacityNotice = computed<{ message: string; wins?: number; poolLink?: boolean } | undefined>(() => {
  const market = status.value
  const cap = maximum.value
  if (practice.value || !liveReady.value || !market || locked.value || market.pending || cap === undefined) return
  const entered = validStake.value
  const minimumStake = minimum.value
  if (cap >= minimumStake && (entered === undefined || entered <= cap)) return

  const wager = entered !== undefined && entered >= minimumStake ? entered : minimumStake
  const { maxStakeBps } = market
  const navSats = tableWagerEquity(market, code.value, edge.value)
  const capacity = (sats: number) => maxStakeBps && sats <= 1_000_000
    ? beaconStakeCapacity(navSats, maxStakeBps, code.value, edge.value, sats)
    : undefined
  const currentCapacity = capacity(wager)
  const wins = currentCapacity?.minWins
  if ((game.value === 'dice' || game.value === 'rocket') && wager === entered &&
      wins !== undefined && wins > chances.value && wins <= maxChances.value) {
    return { message: 'Choose a lower payout to keep your ' + formatAmount(wager) + '-sat stake.', wins }
  }

  const target = cap < minimumStake ? minimumStake : wager
  const range = (target === wager ? currentCapacity : capacity(target))?.range
  if (range && navSats > range.maxEquitySats) {
    return { message: 'The vault is too close to its equity cap for a ' + formatAmount(target) + '-sat stake.' }
  }
  if (range && navSats < range.minEquitySats) {
    return {
      message: 'The pool needs ' + formatAmount(range.minEquitySats - navSats) +
        ' sats more equity for a ' + formatAmount(target) + '-sat stake at these odds.',
      poolLink: true,
    }
  }
  return { message: cap >= minimumStake ? 'The pool can cover up to ' + formatAmount(cap) + ' sats at these odds.'
    : 'No live stake fits the current pool limits at these odds.' }
})
const pendingDraw = computed(() => {
  const draw = ticket.value?.draw
  return !practice.value && running.value && draw?.code === code.value && sameVariant(draw.variant, variant.value) ? draw : undefined
})
const fundedTicket = computed(() => !practice.value && running.value ? ticket.value?.funded : undefined)
watch(() => ticket.value?.funded?.orderTxid ?? status.value?.pending, () => { copied.value = '' })
const nextPool = computed(() => {
  const market = status.value
  if (practice.value || !liveReady.value || !market?.receiptVault || market.savedVault ||
      market.liquidityPending || renewing.value || showDuel.value || lookupBusy.value) return
  const funded = fundedTicket.value
  if (funded) {
    const pick = ticket.value?.selection
    const sameVault = funded.controlAssetId === market.receiptVault.controlAssetId ||
      market.games?.some(slot => slot.evidence?.descriptor.controlAssetId === funded.controlAssetId)
    if (!wallet.value || !pick || pick.code !== code.value || !sameVariant(pick.variant, variant.value) || !sameVault ||
        (market.pending && market.pending !== funded.orderTxid)) return
    return reviewPool(pick)
  }
  if (!market.busy || reviewConflict.value || !gross.value) return
  return reviewPool({ code: code.value, stake: validStake.value })
})
const outcome = computed(() => {
  if (flipping.value) return undefined
  if (practice.value) {
    const result = practiceResult.value
    return result && { ...result, net: result.payout - practiceStake.value }
  }
  const receipt = lastReceipt.value
  if (actionError.value || recovered.value || !receipt || receipt.code !== code.value || !sameVariant(receiptVariant(receipt), variant.value)) return undefined
  return { code: code.value, roll: receipt.roll, payout: receipt.payoutSats, net: receipt.payoutSats - receipt.stakeSats }
})
const instructions = computed(() => {
  if (variant.value?.game === 'slots') return variant.value.wins + ' of 64 combinations win'
  if (variant.value?.game === 'lottery') return 'Win on ' + wagerLabel(code.value, variant.value).toLowerCase()
  if (variant.value?.game === 'wheel') return wagerLabel(code.value, variant.value) + ' win'
  switch (game.value) {
    case 'slots': return 'Match three symbols on the center line'
    case 'dice': return 'Win on rolls 1 through ' + chances.value + ' out of 64'
    case 'rocket': return 'Set a target before launch. Higher targets are harder to reach.'
    case 'coin': return 'Choose heads or tails'
    case 'wheel': return 'Land on pocket ' + wheel.value + ' to win'
    default: return 'One ball from 64. Match number ' + ball.value + ' to win.'
  }
})

watch(() => router.currentRoute.value.query.game, value => {
  if (router.currentRoute.value.path !== '/' || ticket.value) return
  const next = gameFromQuery(value)
  if (next !== game.value) {
    game.value = next
  }
})
watch([code, variant, stake, practice], cancelPracticeDraw, { flush: 'sync' })
watch([code, variant], () => {
  if (!practice.value && !ticket.value) {
    actionError.value = ''
    recovered.value = ''
  }
}, { flush: 'sync' })

function chooseGame(next: ArcadeGame) {
  if (auto.value || renewing.value || (running.value && !practice.value && next === game.value)) return
  if (running.value || practice.value) practice.value = true
  game.value = next
  if (!ticket.value) void router.replace({ query: { ...router.currentRoute.value.query, game: next } })
}
function quickPick() {
  ball.value = 1 + crypto.getRandomValues(new Uint8Array(1))[0] % 64
}
function viewTicket() {
  const active = ticket.value
  if (!active) return
  practice.value = false
  const receipt = active.result?.receipt
  const pick = receipt?.code ?? active.draw?.code ?? active.selection?.code
  const layout = receipt ? receiptVariant(receipt) : active.draw ? active.draw.variant : active.selection?.variant
  if (pick !== undefined && ticketStake.value !== undefined) restoreWager(pick, ticketStake.value, layout)
  if (active.result) {
    actionError.value = active.result.error
    recovered.value = !receipt && !active.result.error ? 'Stake returned to your wallet.' : ''
    dismiss()
  }
}
watch(ticket, active => {
  if (active && !practice.value) viewTicket()
}, { immediate: true })

function restoreWager(pick: number, sats: number, layout?: ArcadeVariant) {
  stake.value = String(sats)
  game.value = layout?.game ?? gameForBet(pick)
  if (game.value === 'slots' || game.value === 'wheel' || game.value === 'lottery') {
    coverage.value[game.value] = layout?.wins ?? defaultWins[game.value]
  }
  if (game.value === 'coin') side.value = pick ? 'tails' : 'heads'
  else if (game.value === 'wheel') wheel.value = layout ? layout.start + 1 : pick - 7
  else if (game.value === 'lottery') ball.value = layout ? layout.start + 1 : pick - 127
  else if (game.value !== 'slots') chances.value = pick % 64
  if (router.currentRoute.value.query.game && router.currentRoute.value.query.game !== game.value) {
    void router.replace({ query: { ...router.currentRoute.value.query, game: game.value } })
  }
}
const { plays, phase: feedPhase } = useRecentPlays(status)
const { personal, verified, refunds, busy: historyBusy, failed: historyFailed, more, showMore, retry: retryHistory } = useWagerHistory(table)
const receipts = computed(() => {
  if (personal.value) return verified.value
  const found = [lookedUp.value, lastReceipt.value, ...plays.value]
  const seen = new Set<string>()
  return found.filter(item => {
    if (!item || seen.has(item.orderTxid)) return false
    seen.add(item.orderTxid)
    return true
  }).filter(item => item !== undefined)
})

const button = computed(() => {
  if (renewing.value) return { disabled: true, label: 'Renewing wallet coins…' }
  if (flipping.value) return { disabled: true, label: practice.value ? current.value.drawing :
    ticketStake.value ? 'Live · ' + formatAmount(ticketStake.value) + ' sats' : 'Checking wager…' }
  if (practice.value && practiceDraw.value?.state === 'unavailable') return { disabled: false, label: 'Retry same draw' }
  if (practice.value) return { disabled: gross.value === undefined, label: game.value === 'coin' ? 'Flip practice coin' : current.value.action }
  if (pending.value) return { disabled: true, label: 'Waiting for wallet…' }
  if (status.value?.pending) return { disabled: true, label: 'Wager in progress' }
  if (livePaused.value) return { disabled: true, label: 'Wagers unavailable' }
  if (!liveReady.value) return { disabled: true, label: status.value || statusError.value ? 'Table unavailable' : 'Checking table…' }
  if (directAdmission.value && status.value?.busy) return { disabled: true, label: 'Pool settling…' }
  if (maximum.value !== undefined && (maximum.value < minimum.value || (validStake.value ?? 0) > maximum.value)) {
    return { disabled: true, label: 'Above pool limit' }
  }
  if (!initialized.value) return { disabled: false, label: 'Set up wallet' }
  if (!wallet.value) return { disabled: false, label: 'Connect wallet' }
  if (balance.value === null) return { disabled: true, label: 'Syncing balance…' }
  if (balance.value < minimum.value) return { disabled: false, label: 'Fund wallet' }
  if (gross.value === undefined) return { disabled: true, label: 'Enter a valid stake' }
  if (needsRenewal.value) return { disabled: true, label: 'Renew wallet coins first' }
  if (validStake.value !== undefined && balance.value < validStake.value) return { disabled: false, label: 'Fund wallet' }
  if (!canFund.value) return (maxNow.value ?? 0) < minimum.value ? { disabled: false, label: 'Fund wallet' } :
    { disabled: true, label: 'Adjust stake' }
  return { disabled: false, label: status.value?.busy ? 'Queue for next batch' : game.value === 'coin' ? 'Place wager' :
    current.value.action + ' · ' + formatAmount(validStake.value!) + ' sats' }
})

const autoBlock = computed(() => {
  if (walletOpen.value || showDuel.value || archivedPool) return 'Return to the game first.'
  if (button.value.disabled) return button.value.label
  if (practice.value) return practiceDraw.value?.state === 'unavailable' ? 'Resolve or dismiss the previous draw first.' : undefined
  if (!wallet.value || !table.owner.value || balance.value === null) return 'Connect your wallet first.'
  if (status.value?.liquidityPending || running.value || status.value?.pending) return 'Finish the pending transaction first.'
  if (!status.value?.shareAssetId || !liveReady.value || status.value.busy) return 'Wait for the pool to reopen.'
  if (!canFund.value || !validStake.value || balance.value < validStake.value) return 'Fund your wallet before continuing.'
  return undefined
})

// Keep the confirmed game, stake, odds, pool and wallet fixed for a run.
watch([practice, game, code, variant, edge, wallet, table.owner, walletOpen, showDuel,
  () => practice.value ? '' : status.value?.shareAssetId, () => router.currentRoute.value.fullPath], () => {
  autoOpen.value = false
  if (auto.value) stopAuto('Table or wallet changed.')
  else autoMessage.value = ''
}, { flush: 'sync' })

watch(validStake, () => {
  if (auto.value) stopAuto('Stake changed.')
  else autoMessage.value = ''
}, { flush: 'sync' })

async function closeAuto() {
  autoOpen.value = false
  await nextTick()
  autoButton.value?.focus()
}

function beginAuto(limits: AutoplayLimits) {
  if (!autoOpen.value || auto.value || autoBlock.value || !validStake.value) return
  autoOpen.value = false
  preferredPractice.value = practice.value
  startAuto(limits, validStake.value)
}

function proofFields(item: FlipReceipt) {
  return [
    { label: 'Round signature', value: item.signature },
    { label: 'Round randomness', value: item.randomness },
    { label: 'Wager ticket', value: item.ticketHex },
    { label: 'Wager transaction', value: item.orderTxid },
    { label: 'Settlement transaction', value: item.txid },
  ]
}

let lookupRevision = 0
let lookupController: AbortController | undefined
let lookupTimer: ReturnType<typeof setTimeout> | undefined
let guestLookup: 'reading' | 'pending' | 'retry' | undefined
const receiptRetryDelays = [500, 1500, 4000, 10_000]
const lookupPanel = ref<HTMLDetailsElement>()
const lookupExpanded = ref(false)
const inspecting = computed(() => lookupExpanded.value && !personal.value)
const timeline = shallowRef<WagerTimelineData>()
const pendingAdmission = shallowRef<BeaconAdmission>()
const lookupStale = ref(false)
const proofRetry = ref(0)
const roundProof = useWagerProof(timeline, inspecting, proofRetry)
const inspectedVault = computed(() => {
  const market = status.value
  const headTxid = timeline.value?.headTxid
  if (!market || !headTxid) return undefined
  if (market.poolHead === headTxid && market.draw) {
    return { draw: market.draw, evidence: market.poolEvidence, renewal: market.renewal }
  }
  return market.peer?.head === headTxid ? market.peer : market.games?.find(slot => slot.head === headTxid)
})
const receiptDraw = computed(() => {
  const draw = inspectedVault.value?.draw
  return !lookupStale.value && timeline.value && draw?.round === timeline.value.round &&
    draw.drand === timeline.value.drand ? draw : undefined
})
const receiptHeads = computed(() => {
  const market = status.value
  return market?.games?.map(slot => slot.head) ?? [market?.poolHead, market?.peer?.head]
})
const receiptHeadChanged = computed(() => {
  const head = timeline.value?.headTxid
  return !!head && receiptHeads.value.some(Boolean) && !receiptHeads.value.includes(head)
})

// Recheck on a new head, including renewal. Only a new receipt can replace
// the pending state, even if the relay proof is already verified.
watch([() => receiptHeads.value.join(','), inspecting], ([, open]) => {
  if (!open) cancelLookup()
  else if (receiptHeadChanged.value && !lookupBusy.value &&
      lookupTimer === undefined && (wallet.value || (guestLookup && !document.hidden))) void lookup()
})

function clearLookupEvidence() {
  if (lookedUp.value) {
    if (proofResult.value?.receipt === lookedUp.value) resetProof()
    lookedUpReport.value = undefined
  }
  pendingAdmission.value = undefined
  timeline.value = undefined
  lookupStale.value = false
}

function cancelLookup() {
  lookupRevision++
  clearTimeout(lookupTimer)
  lookupTimer = undefined
  guestLookup = undefined
  lookupController?.abort()
  lookupController = undefined
  lookupBusy.value = false
}

watch(lookupInput, () => {
  cancelLookup()
  clearLookupEvidence()
  lookupMessage.value = ''
  lookupFailed.value = false
}, { flush: 'sync' })
async function guestLookupVisibilityChanged() {
  if (wallet.value) return
  if (document.hidden) {
    const state = guestLookup
    cancelLookup()
    guestLookup = state === 'reading' ? 'retry' : state
    return
  }
  const revision = lookupRevision
  await nextTick()
  if (revision !== lookupRevision || document.hidden || wallet.value || !inspecting.value ||
      lookupBusy.value || lookupTimer !== undefined) return
  if (guestLookup === 'retry' || (guestLookup === 'pending' && receiptHeadChanged.value)) void lookup()
}
onMounted(() => document.addEventListener('visibilitychange', guestLookupVisibilityChanged))
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', guestLookupVisibilityChanged)
  cancelLookup()
})
watch([wallet, table.owner], ([active, owner], [previous, oldOwner]) => {
  if (active && !previous && owner && owner === oldOwner && !personal.value && lookupPanel.value?.open) {
    if (lookupBusy.value || lookupMessage.value) {
      cancelLookup()
      void lookup()
    }
    return
  }
  cancelLookup()
  clearLookupEvidence()
  lookupInput.value = lookupMessage.value = copied.value = ''
  lookupFailed.value = false
  resetProof()
})

watch(() => router.currentRoute.value.fullPath, () => cancelLookup())
watch(() => router.currentRoute.value.path, () => {
  clearLookupEvidence()
  lookupInput.value = lookupMessage.value = ''
  lookupFailed.value = false
})
watch(() => router.currentRoute.value.hash, async hash => {
  const match = /^#receipt\/([a-f0-9]{64})$/i.exec(hash)
  if (!match) return
  await nextTick()
  if (router.currentRoute.value.hash === hash) void inspectOrder(match[1].toLowerCase())
}, { immediate: true, flush: 'post' })

function copyReceiptLink(orderTxid: string) {
  return copy(window.location.origin + router.resolve({ path: '/' }).href + '#receipt/' + orderTxid.trim().toLowerCase(), 'Receipt link')
}

function viewReceipt() {
  const card = receiptList.value?.querySelector('details')
  if (!card || !lookedUp.value || receipts.value[0] !== lookedUp.value) return
  card.open = true
  card.querySelector('summary')?.focus({ preventScroll: true })
  card.scrollIntoView?.({ block: 'center' })
}

async function inspectOrder(orderTxid: string) {
  if (!lookupPanel.value || !/^[a-f0-9]{64}$/.test(orderTxid)) return
  cancelLookup()
  personal.value = false
  lookupInput.value = orderTxid
  lookupPanel.value.open = true
  lookupExpanded.value = true
  const result = lookup()
  await nextTick()
  lookupPanel.value?.scrollIntoView?.({ block: 'center' })
  await result
}

async function lookup(attempt = 0) {
  if (lookupBusy.value) return
  clearTimeout(lookupTimer)
  lookupTimer = undefined
  const revision = ++lookupRevision
  const path = router.currentRoute.value.fullPath
  const orderTxid = lookupInput.value.trim().toLowerCase()
  const connected = wallet.value
  const owner = table.owner.value
  const controller = connected ? undefined : new AbortController()
  lookupController = controller
  guestLookup = connected ? undefined : 'reading'
  const previous = !connected && timeline.value && roundProof.value === 'verified' && pendingAdmission.value?.orderTxid === orderTxid
    ? { admission: pendingAdmission.value, timeline: timeline.value } : undefined
  const saved = !connected && lookedUp.value?.orderTxid === orderTxid ? lookedUpReport.value : undefined
  if (!previous && !saved) {
    clearLookupEvidence()
    lookupMessage.value = ''
  }
  lookupBusy.value = true
  lookupFailed.value = false
  const isCurrent = () => revision === lookupRevision && path === router.currentRoute.value.fullPath &&
    wallet.value === connected && table.owner.value === owner &&
    orderTxid === lookupInput.value.trim().toLowerCase()
  const retryGuest = () => {
    if (connected) return
    guestLookup = 'retry'
    if (!inspecting.value || document.hidden || attempt >= receiptRetryDelays.length) return
    lookupTimer = setTimeout(() => {
      lookupTimer = undefined
      if (isCurrent() && inspecting.value && !document.hidden) void lookup(attempt + 1)
    }, receiptRetryDelays[attempt])
  }
  const agrees = (details: Pick<BeaconAdmission, 'round' | 'stakeSats' | 'code' | 'slot' | 'drand'>) => !previous ||
    (details.round === previous.admission.round && details.stakeSats === previous.admission.stakeSats &&
      details.code === previous.admission.code && details.slot === previous.admission.slot &&
      details.drand === previous.admission.drand)
  try {
    const heads = receiptHeads.value.join(',')
    let result = await lookupBeaconReceipt(orderTxid, connected, controller?.signal)
    if (!isCurrent()) return
    if (inspecting.value && receiptHeads.value.some(Boolean) && receiptHeads.value.join(',') !== heads &&
      result.status === 'pending' && (!result.timeline || !receiptHeads.value.includes(result.timeline.headTxid))) {
      result = await lookupBeaconReceipt(orderTxid, connected, controller?.signal)
      if (!isCurrent() || !inspecting.value) return
    }
    if (saved) {
      if (result.status === 'pending') {
        if (result.admission && (['round', 'stakeSats', 'code', 'slot', 'drand'] as const).some(key =>
          result.admission![key] !== saved.receipt[key])) throw new Error('The report conflicts with the earlier receipt.')
        lookupMessage.value = 'No newer settlement report. Showing the saved receipt.'
        retryGuest()
      } else if (result.status !== 'settled' || !sameFlipReceipt(result.receipt, saved.receipt)) {
        throw new Error('The report conflicts with the earlier receipt.')
      } else {
        if (!saved.receiptVault && result.receiptVault) lookedUpReport.value = { ...saved, receiptVault: result.receiptVault }
        lookupMessage.value = 'The refreshed receipt matches the verified draw.'
      }
      return
    }
    if (result.status === 'settled') {
      if (!agrees(result.receipt)) throw new Error('The receipt conflicts with the earlier wager details.')
      clearLookupEvidence()
      lookedUpReport.value = result
      if (connected) showSettlement(result.receipt, result.evidence)
      lookupMessage.value = connected ? 'Indexed settlement verified.' : 'Draw verified. Open the receipt to check settlement.'
    } else if (result.status === 'pending') {
      if (result.admission && !agrees(result.admission)) throw new Error('The pool reported conflicting wager details.')
      const observed = result.timeline
      if (previous && observed && (['orderedAt', 'admittedAt'] as const).some(field =>
        previous.timeline[field] !== null && observed[field] !== null && previous.timeline[field] !== observed[field])) {
        throw new Error('The pool reported conflicting wager times.')
      }
      if (previous && !observed) {
        lookupStale.value = true
        lookupMessage.value = 'The latest report has no wager details. Showing the last verified draw.'
        retryGuest()
      } else if (result.admission) {
        if (!connected && observed) guestLookup = 'pending'
        lookupStale.value = false
        pendingAdmission.value = result.admission
        timeline.value = observed && previous ? {
          ...observed,
          orderedAt: observed.orderedAt ?? previous.timeline.orderedAt,
          admittedAt: observed.admittedAt ?? previous.timeline.admittedAt,
        } : observed
        lookupMessage.value = 'Awaiting settlement · ' + admissionLabel(result.admission) +
          (connected ? '' : ' (reported by the pool)')
      } else {
        clearLookupEvidence()
        lookupMessage.value = 'No settled receipt is indexed for this ID yet.'
      }
    } else {
      if (previous) throw new Error('The reported refund conflicts with the earlier admission.')
      clearLookupEvidence()
      lookupMessage.value = 'A stake refund was reported for this wager.'
    }
  } catch (error) {
    if (!isCurrent()) return
    lookupFailed.value = true
    if (saved) {
      lookupMessage.value = (error instanceof Error ? error.message : 'Receipt lookup failed.') + ' Showing the saved receipt.'
      if (error instanceof ReceiptLookupUnavailable || error instanceof UnverifiedReceipt) retryGuest()
    } else if (previous && error instanceof UnverifiedReceipt) {
      lookupStale.value = true
      lookupMessage.value = error.message + ' Showing the last verified draw.'
      retryGuest()
    } else if (error instanceof ReceiptLookupUnavailable) {
      lookupStale.value = !!previous
      lookupMessage.value = previous ? 'Receipt lookup is unavailable. Showing the last verified draw.' : error.message
      retryGuest()
    } else {
      clearLookupEvidence()
      lookupMessage.value = error instanceof Error ? error.message : 'Receipt lookup failed. Try again shortly.'
    }
  } finally {
    if (revision === lookupRevision) {
      if (guestLookup === 'reading') guestLookup = undefined
      lookupController = undefined
      lookupBusy.value = false
    }
  }
}

async function recover() {
  if (auto.value || pending.value || flipping.value || !wallet.value) return
  practice.value = false
  recovered.value = ''
  await run()
}

function setPractice(value: boolean) {
  if (auto.value || renewing.value || (!value && !canViewLive.value)) return
  if (!value && ticket.value) return viewTicket()
  if (value === practice.value) {
    practice.value = value
    return
  }
  practice.value = value
  const cap = maximum.value
  if (validStake.value === undefined || validStake.value < minimum.value || (value && cap !== undefined && validStake.value > cap)) {
    stake.value = String(minimum.value)
  }
}

function adjust(factor: number) {
  const value = validStake.value
  const cap = maximum.value
  if (adjustmentDisabled.value || value === undefined || cap === undefined) return
  const next = Math.max(minimum.value, Math.floor(value * factor))
  stake.value = String(Math.min(next, cap))
}

async function submit() {
  if (auto.value || autoOpen.value || button.value.disabled) return
  autoMessage.value = ''
  if (practice.value) return playRound()
  if (!initialized.value) {
    await router.push({ path: '/setup', query: { game: game.value } })
    return
  }
  if (!wallet.value) {
    await connect().catch(() => undefined)
    if (!wallet.value) emit('open-wallet')
    return
  }
  if (button.value.label === 'Fund wallet') {
    emit('open-wallet')
    return
  }
  return playRound()
}

async function playRound() {
  const sats = validStake.value
  if (!sats || button.value.disabled) return
  if (practice.value) {
    const payout = practiceDraw.value?.state === 'unavailable' ? practiceDraw.value.gross : gross.value
    if (payout === undefined) return
    practice.value = true
    practiceStake.value = sats
    const result = await drawPractice(code.value, payout, variant.value)
    if (!result || !session.recordPractice(String(result.round), sats, result.payout)) return
    return result.payout - sats
  }
  if (gross.value === undefined || !wallet.value) return
  recovered.value = ''
  const receipt = await run({ code: code.value, stake: sats, variant: variant.value })
  if (receipt && receipt.stakeSats === sats) return receipt.payoutSats - sats
}
</script>

<style scoped>
.history-mode { width: min(100%, 300px); margin-block: 14px 6px; }
.history-more { margin-top: 12px; }
.history-refund { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding-block: 12px; border-bottom: 1px solid var(--line); }
.history-refund code { color: var(--muted); }
.history-refund button { margin-left: auto; }
.stake-capacity {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: .7rem;
  padding: .5rem .65rem;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.stake-capacity > .casino-message { margin: 0; }
.stake-capacity > :is(a, button) { display: inline-flex; align-items: center; min-height: 34px; }
.live-pause {
  padding: .65rem .75rem;
  border: 1px solid var(--line);
  border-left: 3px solid #ffbc42;
  border-radius: 8px;
  font-size: .85rem;
}
.live-pause p { margin: .25rem 0 0; color: var(--muted); }
.pool-alternative { padding: .65rem 0 .25rem; margin-top: .6rem; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.wager-tracking { color: var(--muted); font-size: .83rem; overflow-wrap: anywhere; }
.wager-tracking p { margin: 0; text-align: center; }
.tracking-line { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
.tracking-line button { min-height: 44px; flex-shrink: 0; }
.tracking-line a { display: inline-flex; align-items: center; min-height: 44px; text-align: right; }
.live-pause-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
.live-pause-actions > :is(a, button) { display: inline-flex; align-items: center; min-height: 36px; }
.table-actions { display: flex; align-items: center; gap: 12px; }
.duel-trigger { min-height: 34px; padding-inline: 9px; white-space: nowrap; font-size: .79rem !important; color: #ffe0a2; }
.duel-trigger[aria-expanded=true] { border-color: #9c8057; background: #373246; }
@media (max-width: 420px) {
  .table-actions { gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
  .duel-trigger { min-height: 44px; padding-inline: 7px; }
}
</style>
