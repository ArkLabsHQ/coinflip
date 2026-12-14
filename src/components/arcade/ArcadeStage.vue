<template>
  <div class="arcade-stage" :class="{
    'is-drawing': spinning, 'is-waiting': spinning && waiting,
    'is-settled': settled, 'is-won': settled && won,
  }" :data-game="game" aria-hidden="true">
    <svg class="arcade-scene" viewBox="0 0 620 356" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient :id="uid('rail')" x2="0" y2="1">
          <stop stop-color="#f8d790" />
          <stop offset=".18" stop-color="#b77f44" />
          <stop offset=".5" stop-color="#684632" />
          <stop offset=".72" stop-color="#d89e59" />
          <stop offset="1" stop-color="#634539" />
        </linearGradient>
        <linearGradient :id="uid('steel')" x2="0" y2="1">
          <stop stop-color="#697489" />
          <stop offset=".22" stop-color="#353c54" />
          <stop offset=".74" stop-color="#1b2134" />
          <stop offset="1" stop-color="#3e465f" />
        </linearGradient>
        <linearGradient :id="uid('cabinet')" x2="0" y2="1">
          <stop stop-color="#474361" />
          <stop offset=".54" stop-color="#281e38" />
          <stop offset="1" stop-color="#100f22" />
        </linearGradient>
        <linearGradient :id="uid('ivory')" x2="0" y2="1">
          <stop stop-color="#ab9d97" />
          <stop offset=".22" stop-color="#ece0c9" />
          <stop offset=".56" stop-color="#fff5df" />
          <stop offset=".83" stop-color="#d8cbb7" />
          <stop offset="1" stop-color="#928983" />
        </linearGradient>
        <linearGradient :id="uid('line')" x2="0" y2="1">
          <stop stop-color="#fff5c3" />
          <stop offset="1" stop-color="#e99e3f" />
        </linearGradient>
        <linearGradient :id="uid('trail')" x1="0" x2="1">
          <stop stop-color="#bd714a" stop-opacity=".2" />
          <stop offset="1" stop-color="#ffd993" />
        </linearGradient>
        <linearGradient :id="uid('trail-fill')" x2="0" y2="1">
          <stop stop-color="#ce8857" stop-opacity=".24" />
          <stop offset="1" stop-color="#ce8857" stop-opacity=".01" />
        </linearGradient>
        <radialGradient :id="uid('gold')" cx=".35" cy=".28" r=".79">
          <stop stop-color="#ffebae" />
          <stop offset=".31" stop-color="#eeba69" />
          <stop offset=".69" stop-color="#b77836" />
          <stop offset=".88" stop-color="#f3bf78" />
          <stop offset="1" stop-color="#654135" />
        </radialGradient>
        <radialGradient :id="uid('enamel')" cx=".37" cy=".29" r=".76">
          <stop stop-color="#39425c" />
          <stop offset="1" stop-color="#161a2d" />
        </radialGradient>
        <radialGradient :id="uid('ball')" cx=".32" cy=".23" r=".75">
          <stop stop-color="#fff3da" />
          <stop offset=".29" stop-color="#e9b9d1" />
          <stop offset=".65" stop-color="#c866a0" />
          <stop offset="1" stop-color="#813e81" />
        </radialGradient>
        <radialGradient :id="uid('shadow')">
          <stop stop-color="#080813" stop-opacity=".9" />
          <stop offset="1" stop-color="#080813" stop-opacity="0" />
        </radialGradient>
        <clipPath :id="uid('viewport')"><rect x="-45" y="-49" width="90" height="98" rx="8" /></clipPath>
        <g :id="uid('symbol-0')" stroke-linejoin="round">
          <path d="M-25-10-12-24H12L25-10 0 26Z" fill="#18464f" stroke="#326772" stroke-width="2.5" />
          <path d="M-25-10-12-24H12L25-10 0 26Z" fill="#61c9b0" />
          <path d="M-25-10H25L0 26Z" fill="#319e92" />
          <path d="M-12-24-9-10 0 26 9-10 12-24Z" fill="#a2e3c9" />
          <path d="M-25-10 0 26-9-10Z" fill="#49b2a1" />
          <path d="M-25-10H25M-12-24-9-10 0 26 9-10 12-24" fill="none" stroke="#edffeb" stroke-opacity=".62" stroke-width="1.25" />
        </g>
        <g :id="uid('symbol-1')">
          <path d="M-16 0C-17-13-3-19 8-24M16 0C17-13 13-21 8-24M8-24Q24-31 31-20Q20-17 8-24" fill="none" stroke="#477253" stroke-width="3.5" stroke-linecap="round" />
          <path d="M11-25Q23-32 31-20Q20-17 11-25" fill="#65a66d" />
          <circle cx="-16" cy="7" r="13" fill="#982d56" />
          <circle cx="-18" cy="5" r="11" fill="#da5275" />
          <circle cx="15" cy="11" r="13" fill="#832c57" />
          <circle cx="13" cy="9" r="11" fill="#e3617e" />
          <path d="M-25 2q2-4 5-4M7 5q2-4 5-4" fill="none" stroke="#ffc2be" stroke-width="2.2" stroke-linecap="round" />
        </g>
        <g :id="uid('symbol-2')" stroke-linejoin="round">
          <path d="M-24-14-12-4 0-22 12-4 24-14 17 18H-17Z" fill="#a3642f" stroke="#9e622e" stroke-width="2.75" />
          <path d="M-24-14-12-4 0-22 12-4 24-14 17 14H-17Z" :fill="paint('gold')" />
          <path d="M-17 14H17V20H-17Z" fill="#d29345" />
          <path d="M0-9 5-2 0 5-5-2Z" fill="#9c466c" />
          <path d="M-21-9-13-.5M0-17 10-2M-16 15H16" fill="none" stroke="#ffedac" stroke-width="1.5" stroke-linecap="round" />
        </g>
        <g :id="uid('symbol-3')">
          <path d="M0-25 6-7 25 0 6 6 0 25-7 6-25 0-7-7Z" fill="#6d469b" stroke="#633c90" stroke-width="2" stroke-linejoin="round" />
          <path d="M0-25 6-7 25 0 6 6 0 25-7 6-25 0-7-7Z" fill="#ad82dc" />
          <path d="M0-25 0 0 25 0 6-7ZM0 25 0 0-25 0-7 6Z" fill="#dcc2ee" />
          <path d="M0 0 6 6 0 25ZM0 0-7-7 0-25Z" fill="#9269cc" />
          <circle r="3" fill="#f3dcff" />
        </g>
      </defs>

      <g v-if="game === 'coin'">
        <ellipse cx="310" cy="273" rx="240" ry="48" :fill="paint('shadow')" />
        <path d="M105 241H515M133 249H487" stroke="#bc8957" stroke-opacity=".27" />
        <ellipse cx="310" cy="248" rx="157" ry="32" fill="#252641" stroke="#6b5253" />
        <ellipse cx="310" cy="249" rx="145" ry="25" fill="#222137" stroke="#45405b" />
        <ellipse cx="310" cy="251" rx="134" ry="15" fill="#1e1b31" />
        <g transform="translate(310 174)">
          <g class="arcade-coin" :data-face="coinFace">
            <ellipse cx="7" cy="4" rx="88" ry="96" fill="#794a32" stroke="#453044" stroke-width="2" transform="rotate(-13)" />
            <ellipse cx="5" cy="2" rx="88" ry="96" :fill="paint('rail')" transform="rotate(-13)" />
            <ellipse cx="5" cy="2" rx="84" ry="92" fill="none" stroke="#52393a" stroke-dasharray="1 3" stroke-width="7" transform="rotate(-13)" />
            <g transform="rotate(-13) scale(.93 1)">
              <circle r="95" :fill="paint('gold')" stroke="#e9c188" stroke-width="1.5" />
              <circle r="88" fill="none" stroke="#6e4827" stroke-width="2" opacity=".8" />
              <circle r="83" fill="none" stroke="#f8daa4" stroke-width="3" stroke-dasharray="1 5" stroke-linecap="round" />
              <circle r="76" :fill="paint('gold')" stroke="#965f38" stroke-width="1.5" />
              <circle r="69" fill="none" stroke="#8a572e" stroke-opacity=".38" />
              <path d="M-52-15Q-45-39-21-52M38 43Q25 56 8 58" fill="none" stroke="#fff1cd" stroke-opacity=".25" stroke-width="2" stroke-linecap="round" />
              <g class="arcade-coin-heads" transform="translate(-1 1)">
                <path d="M-23-32H7C34-32 39-12 24-2 43 7 36 33 11 33H-23M-14-32V33M-6-44V-32M10-44V-32M-6 33V43M10 33V43M-12-3H9"
                  fill="none" stroke="#80512c" stroke-width="10" stroke-linecap="round" />
                <path d="M-24-34H6C33-34 38-14 23-4 42 5 35 31 10 31H-24M-15-34V31M-7-46V-34M9-46V-34M-7 31V41M9 31V41M-13-5H8"
                  fill="none" :stroke="paint('line')" stroke-width="7" stroke-linecap="round" />
              </g>
              <g class="arcade-coin-tails">
                <path d="M0-52 10-13 45-29 22-4 51 9 15 13 0 52-13 15-48 24-22 1-50-8-13-13Z" fill="#84512d" transform="translate(1 2)" />
                <path d="M0-52 10-13 45-29 22-4 51 9 15 13 0 52-13 15-48 24-22 1-50-8-13-13Z" :fill="paint('line')" stroke="#daa15c" />
                <path d="M0-52 0 0 45-29 22-4 51 9 0 0 0 52-13 15-48 24 0 0-50-8-13-13Z" fill="#bd7939" />
                <circle r="10" :fill="paint('gold')" stroke="#7f512c" />
              </g>
            </g>
          </g>
        </g>
      </g>

      <g v-else-if="game === 'slots'" transform="translate(-49.6 -23.5) scale(1.16)">
        <g transform="translate(310 174)" stroke="#ffb5cd" fill="none">
          <path v-for="i in 44" :key="i" :transform="`rotate(${i * 360 / 44})`"
            :d="i % 2 ? 'M0 -88V-138' : 'M0 -98V-127'" stroke-opacity=".14" />
          <circle r="124" stroke-opacity=".2" />
          <circle r="119" stroke-opacity=".2" />
        </g>
        <g v-for="side in [-1, 1]" :key="side" :transform="`translate(310 0) scale(${side} 1)`">
          <path d="M22 80H100L89 85H22ZM27 90H78L67 94H27Z" :fill="paint('rail')" />
          <path d="M41 79 60 60 79 79M47 79 60 66 73 79" fill="none" stroke="#e9b86f" stroke-opacity=".72"/>
          <path v-for="(spark, i) in slotSparks" :key="i" :transform="`translate(${spark[0]} ${spark[1]}) scale(${spark[2]})`"
            d="M0-12Q1-1 9 0Q1 1 0 12Q-1 1-9 0Q-1-1 0-12Z" fill="#ffdfaa" />
        </g>
        <use :href="`#${uid('symbol-2')}`" transform="translate(310 72) scale(.8)" />
        <ellipse cx="310" cy="272" rx="247" ry="51" :fill="paint('shadow')" />
        <rect x="114" y="106" width="392" height="148" rx="40" fill="#111126" stroke="#171629" stroke-width="10" />
        <rect x="112" y="97" width="396" height="150" rx="34" :fill="paint('rail')" />
        <rect x="116" y="101" width="388" height="142" rx="32" :fill="paint('cabinet')" stroke="#a27e56" />
        <rect x="132" y="118" width="356" height="106" rx="17" fill="#191524" stroke="#947454" stroke-width="2" />
        <path d="M134 111H486M134 231H486" fill="none" stroke="#e3a65b" stroke-opacity=".62" stroke-width="1.5" />
        <g v-for="(light, i) in slotLights" :key="i" :style="{ animationDelay: `${i * -65}ms` }" class="arcade-slot-light">
          <circle :cx="light" cy="108" r="2" fill="#ffe5ab" />
          <circle :cx="light" cy="235" r="2" fill="#e9a155" />
        </g>
        <g v-for="(symbol, i) in reelSymbols" :key="i" :transform="`translate(${200 + i * 110} 171)`">
          <rect x="-50" y="-53" width="100" height="106" rx="13" fill="#0f1120" stroke="#d19b63" stroke-width="1.25" />
          <g :clip-path="paint('viewport')">
            <rect x="-45" y="-49" width="90" height="98" rx="8" :fill="paint('ivory')" />
            <path d="M-45 0H45" stroke="#806d73" stroke-opacity=".23" stroke-dasharray="3 5" />
            <g v-if="spinning" class="arcade-reel-strip" :style="{ animationDuration: `${440 + i * 44}ms` }">
              <use v-for="symbolIndex in 7" :key="symbolIndex" :href="`#${uid('symbol-' + ((symbolIndex + i + 2) % 4))}`" :y="(symbolIndex - 2) * 55" />
            </g>
            <g v-if="spinning" class="arcade-reel-pending">
              <rect x="-45" y="-49" width="90" height="98" :fill="paint('steel')" />
              <path d="M-35-32V-40H-27M27-40H35V-32M-35 32V40H-27M27 40H35V32" fill="none" stroke="#ffd99e" stroke-opacity=".42" />
              <path d="M-18 2 0-16 18 2M-18 10 0-8 18 10M-10 10 0 0 10 10" fill="none"
                stroke="#f9d49e" stroke-opacity=".68" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />
            </g>
            <use v-else :href="`#${uid('symbol-' + symbol)}`" class="arcade-reel-face"
              :style="{ '--reel-delay': `${i * 40}ms` }" />
            <rect x="-44" y="-48" width="88" height="96" rx="7" fill="none" stroke="#544b5c" stroke-opacity=".28" stroke-width="2" />
          </g>
        </g>
        <path d="m125 165 8 6-8 6Zm370 0-8 6 8 6Z" fill="#ffe1a3" />
        <path d="M296 100 310 90 324 100M296 244 310 253 324 244" :fill="paint('rail')" />
        <path d="M310 92V84" stroke="#e6af70" stroke-width="1.5" />
        <text v-if="variantLabel" x="310" y="284" class="arcade-rule">{{ variantLabel }}</text>
      </g>

      <g v-else-if="game === 'dice'">
        <ellipse cx="310" cy="231" rx="219" ry="104" :fill="paint('shadow')" />
        <ellipse cx="310" cy="206" rx="170" ry="51" fill="#2b4052" stroke="#45576b" />
        <ellipse cx="310" cy="211" rx="157" ry="38" fill="#273447" stroke="#3b5567" />
        <ellipse cx="310" cy="214" rx="118" ry="26" fill="#233347" />
        <g transform="translate(252 159)">
          <g class="arcade-die arcade-die-first">
            <path d="M0-66 53-19 38 38 0 66-37 38-49-19Z" fill="#478c9a" stroke="#172c3c" stroke-width="2" />
            <path d="M0-66-22-31 0 21 24-31Z" fill="#aee4e2" />
            <path d="M0-66-49-19-22-31ZM0-66 24-31 53-19Z" fill="#78b8c2" />
            <path d="M-49-19-22-31 0 21-37 38Z" fill="#62a4b0" />
            <path d="M53-19 24-31 0 21 38 38Z" fill="#3e7588" />
            <path d="M-37 38 0 21 38 38 0 66Z" fill="#497584" />
            <path d="M-22-31 0 21 24-31M-49-19-22-31 0-66 24-31 53-19" fill="none" stroke="#d3fbeb" stroke-opacity=".62" />
            <text v-if="!spinning" x="0" y="-12" dy=".36em" class="arcade-die-value" fill="#193949">{{ dieValues[0] }}</text>
          </g>
        </g>
        <g transform="translate(367 172)">
          <g class="arcade-die arcade-die-second">
            <path d="M0-65 48-20 36 37 0 63-35 37-48-20Z" fill="#9776b6" stroke="#29263e" stroke-width="2" />
            <path d="M0-65-22-30 0 18 23-30Z" fill="#d8b8e4" />
            <path d="M0-65-48-20-22-30ZM0-65 23-30 48-20Z" fill="#ae92cb" />
            <path d="M-48-20-22-30 0 18-35 37Z" fill="#ab89c5" />
            <path d="M48-20 23-30 0 18 36 37Z" fill="#83659e" />
            <path d="M-35 37 0 18 36 37 0 63Z" fill="#6d537f" />
            <path d="M-22-30 0 18 23-30M-48-20-22-30 0-65 23-30 48-20" fill="none" stroke="#ffe0fc" stroke-opacity=".63" />
            <text v-if="!spinning" x="0" y="-13" dy=".36em" class="arcade-die-value" fill="#503369">{{ dieValues[1] }}</text>
          </g>
        </g>
        <g transform="translate(152 271)">
          <rect width="316" height="7" rx="3.5" fill="#3e405a" />
          <rect v-if="threshold" :width="316 * threshold / 64" height="7" rx="3.5" fill="#68c7b1" />
          <path d="M0 11v4m39.5-4v3m39.5-3v4m39.5-4v3m39.5-3v4m39.5-4v3m39.5-3v4m39.5-4v3m39.5-3v4" fill="none" stroke="#848399" stroke-width="1.2" />
          <path v-if="settled" :transform="`translate(${316 * ((roll ?? 0) + .5) / 64} 0)`" d="M0-1-5-8H5ZM0 7v7" fill="#e8e3f0" stroke="#e8e3f0" stroke-width="1.5" />
          <text x="0" y="30" class="arcade-scale-label">1</text>
          <text x="316" y="30" class="arcade-scale-label">64</text>
        </g>
      </g>

      <g v-else-if="game === 'wheel'">
        <ellipse cx="310" cy="220" rx="169" ry="95" :fill="paint('shadow')" />
        <circle cx="310" cy="177" r="123" :fill="paint('steel')" stroke="#5d4c60" stroke-width="2" />
        <circle cx="310" cy="174" r="116" :fill="paint('rail')" />
        <circle cx="310" cy="174" r="108" fill="#231c37" stroke="#f2c583" stroke-opacity=".65" />
        <g transform="translate(310 174)">
          <g ref="wheel" class="arcade-wheel" :style="{
            '--wheel-turn': `${wheelTurn}deg`,
            '--wheel-land-from': `${wheelLandFrom}deg`,
          }">
            <g v-for="(sector, i) in wheelSectors" :key="i" class="arcade-wheel-sector" :class="{ 'is-covered': wheelCovered[i] }">
              <path :d="sector.path" :fill="sector.color" stroke="#dca15f" stroke-width="1.4" />
              <path :d="sector.light" class="arcade-wheel-glint" fill="none" />
              <text :transform="`rotate(${i * 45}) translate(0 -77)`" class="arcade-wheel-value" dy=".34em" fill="#fff0d3">{{ i + 1 }}</text>
              <circle :cx="sector.pin.x" :cy="sector.pin.y" r="2.5" fill="#ffdb9c" />
            </g>
            <circle r="48" fill="none" stroke="#2b2034" stroke-opacity=".52" />
            <circle r="40" :fill="paint('gold')" stroke="#eeb578" />
            <circle r="34" fill="#473049" stroke="#735363" />
            <circle r="27" :fill="paint('enamel')" stroke="#ac805d" />
            <path d="M0-17 4-4 17 0 4 4 0 17-4 4-17 0-4-4Z" :fill="paint('gold')" />
          </g>
        </g>
        <g class="arcade-wheel-pointer">
          <path d="M296 53H324L318 64 310 81 302 64Z" fill="#342336" stroke="#2c1f3a" stroke-width="5" />
          <path d="M296 52H324L318 61 310 79 302 61Z" :fill="paint('gold')" stroke="#ffdda0" />
          <path d="M310 57v12" fill="none" stroke="#916029" stroke-opacity=".72" />
        </g>
      </g>

      <g v-else-if="game === 'rocket'">
        <g transform="translate(109 67)">
          <rect width="402" height="214" rx="20" :fill="paint('enamel')" stroke="#4b4357" stroke-width="2" />
          <rect x="5" y="5" width="392" height="204" rx="16" fill="#24213a" stroke="#64536a" />
          <path d="M30 40H372M30 74H372M30 108H372M30 142H372M30 176H372M30 40V176M87 40V176M144 40V176M201 40V176M258 40V176M315 40V176M372 40V176" fill="none" stroke="#6b607f" stroke-opacity=".32" />
          <path d="M30 40V176H372" fill="none" stroke="#998399" stroke-opacity=".63" />
          <path d="M34 174Q201.5 174 369 38" fill="none" stroke="#a7767c" opacity=".45" stroke-dasharray="3 5" />
          <path v-if="threshold" :d="`M${target.x} ${target.y}V176`" fill="none" stroke="#d3a381" stroke-dasharray="3 4" opacity=".8" />
          <circle v-if="threshold" class="arcade-rocket-target" :cx="target.x" :cy="target.y" r="5" fill="#2d2542" stroke="#e2bb8d" stroke-width="1.5" />
          <svg x="0" y="0" width="402" height="214" overflow="hidden">
            <path v-if="settled" class="arcade-flight-fill" :d="rocketTrail + `L${flight.x} 176Z`" :fill="paint('trail-fill')" />
            <path v-if="settled" class="arcade-flight-line" :d="rocketTrail" fill="none" :stroke="paint('trail')"
              pathLength="1" stroke-width="2.5" stroke-linecap="round" />
            <g class="arcade-rocket" :style="{ '--rocket-x': flight.x + 'px', '--rocket-y': flight.y + 'px' }">
              <g transform="rotate(58)">
                <path v-if="spinning || settled" class="arcade-rocket-flame" d="M0 15Q-9 26 0 45 9 26 0 15Z" fill="#dd805c" />
                <path d="M-10 7-20 13-18 25-8 18M10 7 20 13 18 25 8 18" fill="#b34f70" stroke="#ed9f8c" stroke-width="1.2" />
                <path d="M0-26Q15-14 11 13L7 20H-7L-11 13Q-15-14 0-26Z" :fill="paint('ivory')" stroke="#eed9c5" />
                <path d="M0-26Q11-18 13-6H-13Q-11-18 0-26Z" fill="#cf7181" stroke="#f2ab9d" stroke-width=".75" />
                <path d="M-7 15H7V20H-7Z" :fill="paint('steel')" />
                <circle cy="2" r="6" fill="#534d6d" stroke="#ad8f9d" stroke-width="1.5" />
                <path d="M-3-.5 0-2" stroke="#baa7c1" stroke-linecap="round" />
              </g>
            </g>
          </svg>
          <g fill="#cfa77e">
            <circle cx="15" cy="15" r="2" /><circle cx="387" cy="15" r="2" />
            <circle cx="15" cy="199" r="2" /><circle cx="387" cy="199" r="2" />
          </g>
        </g>
      </g>

      <g v-else>
        <ellipse cx="310" cy="270" rx="223" ry="39" :fill="paint('shadow')" />
        <path d="M351 172Q374 208 422 212" fill="none" stroke="#18162c" stroke-width="27" stroke-linecap="round" />
        <path d="M351 172Q374 208 422 212" fill="none" stroke="#996438" stroke-width="22" stroke-linecap="round" />
        <path d="M351 171Q374 207 422 210" fill="none" stroke="#e1ae61" stroke-width="18" stroke-linecap="round" />
        <path d="M351 171Q374 207 422 210" fill="none" stroke="#36344e" stroke-width="15" stroke-linecap="round" />
        <path d="m229 225-15 32h132l-14-32Z" fill="#30334c" stroke="#61617e" />
        <path d="M211 252H350Q358 252 358 261V266H202V261Q202 252 211 252Z" fill="#744a37" stroke="#946c55" />
        <path d="M204 260Q204 253 212 253H348Q356 253 356 260ZM204 262H356V264H204Z" fill="#ca9355" />
        <path d="M212 254H348" stroke="#f6cf8e" stroke-linecap="round" />
        <circle cx="280" cy="150" r="103" :fill="paint('steel')" stroke="#84718a" stroke-width="2" />
        <circle cx="280" cy="150" r="98" :fill="paint('rail')" />
        <g>
          <circle cx="280" cy="150" r="95" fill="#26223d" />
          <path d="M194 150a86 86 0 0 1 159-45Q260 88 199 180a86 86 0 0 1-5-30Z" fill="#4a345f" />
          <path d="M202 135a79 79 0 0 1 97-62Q224 78 202 135Z" fill="#694579" />
          <path d="M280 66v165M199 150h162M223 93l114 114M337 93 223 207" stroke="#ba9bca" stroke-opacity=".17" stroke-width="3" />
          <g class="arcade-lottery-drum">
            <g v-for="(ball, i) in lotteryBalls" :key="i" :transform="`translate(${ball.x} ${ball.y})`">
              <circle r="16" :fill="ball.color" stroke="#302442" stroke-width="2" />
              <circle cy="-1" r="11" fill="#fff1db" stroke="#e1cfc1" />
              <text y="-1" dy=".35em" class="arcade-drum-value" fill="#563d59">{{ ball.value }}</text>
            </g>
          </g>
          <path d="M206 135q11-41 53-54M214 155q1 23 14 43" fill="none" stroke="#f1c9df" stroke-opacity=".39" stroke-width="4" stroke-linecap="round" />
          <circle cx="280" cy="150" r="92" fill="none" stroke="#af85ba" stroke-opacity=".24" stroke-width="2" />
        </g>
        <path d="M382 243H468L459 259H391Z" :fill="paint('rail')" />
        <ellipse cx="425" cy="242" rx="43" ry="10" fill="#28243c" stroke="#c89d6d" />
        <text v-if="variantLabel" x="310" y="305" class="arcade-rule">{{ variantLabel }}</text>
        <g v-if="settled" class="arcade-drawn-ball">
          <circle cx="425" cy="211" r="31" :fill="paint('ball')" stroke="#c579a9" stroke-width="1.5" />
          <circle cx="425" cy="209" r="20" fill="#fff1db" stroke="#c68fae" />
          <text x="425" y="209" dy=".34em" class="arcade-lottery-value" fill="#583850">{{ (displayedRoll ?? 0) + 1 }}</text>
        </g>
      </g>
    </svg>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { variantCovers, variantRoll, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { wagerLabel } from './games'

const props = defineProps<{
  game: 'coin' | 'slots' | 'dice' | 'wheel' | 'rocket' | 'lottery'
  code: number
  roll?: number
  spinning: boolean
  waiting?: boolean
  won?: boolean
  variant?: ArcadeVariant
}>()

const base = useId()
const uid = (name: string) => `${base}-${name}`
const paint = (name: string) => `url(#${uid(name)})`
const settled = computed(() => !props.spinning && props.roll !== undefined && Number.isInteger(props.roll) && props.roll >= 0 && props.roll < 64)
const activeVariant = computed(() => props.variant?.game === props.game ? props.variant : undefined)
const displayedRoll = computed(() => settled.value && props.roll !== undefined ? variantRoll(activeVariant.value, props.roll) : undefined)
const variantLabel = computed(() => activeVariant.value ? wagerLabel(props.code, activeVariant.value) : undefined)
const coinFace = computed(() => settled.value ? (props.roll ?? 0) % 2 : props.code % 2)
const threshold = computed(() => (props.code % 64 + 64) % 64)
const reelSymbols = computed(() => {
  const roll = displayedRoll.value ?? 11
  return [Math.floor(roll / 16), Math.floor(roll / 4) % 4, roll % 4]
})
const dieValues = computed(() => {
  const roll = settled.value ? props.roll ?? 0 : 34
  return [Math.floor(roll / 8) + 1, roll % 8 + 1]
})
const wheelStart = computed(() => activeVariant.value?.start ?? Math.max(0, Math.min(7, props.code - 8)))
const wheelTurn = computed(() => -45 * (displayedRoll.value === undefined ? wheelStart.value : displayedRoll.value % 8))
const wheelCovered = computed(() => {
  const variant = activeVariant.value
  return variant?.game === 'wheel' ? wheelSectors.map((_, i) => variantCovers(variant, i)) : []
})
const wheel = ref<SVGGElement | null>(null)
const wheelLandFrom = ref(0)

function displayedWheelTurn() {
  const turn = wheel.value && Number.parseFloat(getComputedStyle(wheel.value).rotate)
  return turn !== null && Number.isFinite(turn) ? turn : wheelTurn.value
}

watch(settled, isSettled => {
  if (!isSettled || !wheel.value) return
  // Use the rendered angle before Vue removes the spin to keep the landing continuous.
  const forward = ((wheelTurn.value - displayedWheelTurn()) % 360 + 360) % 360
  wheelLandFrom.value = wheelTurn.value - forward
})
const slotSparks = [[150, 68, .68], [211, 105, .42], [224, 204, .8], [123, 264, .45], [185, 73, .26]]
const slotLights = [162, 199, 236, 273, 310, 347, 384, 421, 458]

function polar(radius: number, degrees: number) {
  const angle = degrees * Math.PI / 180
  return { x: radius * Math.sin(angle), y: -radius * Math.cos(angle) }
}

const wheelSectors = ['#7a3d62', '#3e6480', '#85703e', '#565185', '#7a3d62', '#3e6480', '#85703e', '#565185']
  .map((color, i) => {
    const start = i * 45 - 22.5, end = start + 45
    const a = polar(103, start), b = polar(103, end), c = polar(38, end), d = polar(38, start)
    const glintLeft = polar(99, start + 2), glintRight = polar(99, end - 2)
    return {
      color,
      path: `M${a.x} ${a.y}A103 103 0 0 1 ${b.x} ${b.y}L${c.x} ${c.y}A38 38 0 0 0 ${d.x} ${d.y}Z`,
      light: `M${glintLeft.x} ${glintLeft.y}A99 99 0 0 1 ${glintRight.x} ${glintRight.y}`,
      pin: polar(100, i * 45),
    }
  })

// The balls rotate about (280, 150). Keep their 17px rims inside the glass
// at every angle so the browser can composite the drum without a clip mask.
const lotteryBalls = [
  { x: 223, y: 188, value: 7, color: '#b478bf' },
  { x: 261, y: 186, value: 42, color: '#6f9fa9' },
  { x: 246, y: 216, value: 28, color: '#c988ab' },
  { x: 280, y: 224, value: 31, color: '#9678c2' },
  { x: 314, y: 216, value: 17, color: '#cfa26d' },
  { x: 337, y: 188, value: 55, color: '#bd7494' },
  { x: 299, y: 186, value: 64, color: '#6a97ac' },
  { x: 280, y: 156, value: 12, color: '#c88ca5' },
]

function trajectory(depth: number) {
  const t = depth / 64
  return { x: 34 + 335 * t, y: 174 - 136 * t * t }
}

const target = computed(() => trajectory(65 - threshold.value))
const flight = computed(() => trajectory(settled.value ? 64 - (props.roll ?? 0) : 0))
const rocketTrail = computed(() => {
  const { x, y } = flight.value
  return `M34 174Q${(x + 34) / 2} 174 ${x} ${y}`
})
</script>

<style scoped>
.arcade-stage {
  --stage-light: #433c62;
  width: 100%;
  height: clamp(264px, 42vw, 414px);
  display: grid;
  place-items: center;
  overflow: hidden;
  isolation: isolate;
  background:
    repeating-linear-gradient(123deg, #f8deff05 0 1px, transparent 1px 5px),
    radial-gradient(ellipse at 50% 7%, var(--stage-light), #262740 54%, #171a2c 92%);
}

.arcade-stage[data-game="dice"] { --stage-light: #3a5666; }
.arcade-stage[data-game="slots"] { --stage-light: #554062; }
.arcade-stage[data-game="wheel"] { --stage-light: #524368; }
.arcade-stage[data-game="rocket"] { --stage-light: #533c5e; }
.arcade-stage[data-game="lottery"] { --stage-light: #554263; }

.arcade-scene {
  display: block;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.arcade-die-value,
.arcade-lottery-value,
.arcade-drum-value,
.arcade-scale-label,
.arcade-wheel-value {
  text-anchor: middle;
  font-family: inherit;
  font-variant-numeric: tabular-nums;
  font-weight: 750;
}

.arcade-coin[data-face="1"] .arcade-coin-heads,
.arcade-coin[data-face="0"] .arcade-coin-tails { visibility: hidden; }

.arcade-die-value { font-size: 19px; }
.arcade-lottery-value { font-size: 22px; }
.arcade-drum-value { font-size: 10px; }
.arcade-scale-label { font-size: 11px; fill: #b7aec4; }
.arcade-rule { text-anchor: middle; font-size: 17px; font-weight: 650; fill: #e6d9ee; }
.arcade-wheel-value { font-size: 16px; }
.arcade-wheel { rotate: var(--wheel-turn); }
.arcade-wheel-glint { stroke: #fbd5a5; stroke-opacity: .34; }
.arcade-wheel-sector.is-covered .arcade-wheel-glint { stroke: #ffe294; stroke-opacity: 1; stroke-width: 4; }
.arcade-wheel-sector.is-covered .arcade-wheel-value { fill: #ffeaab; }
.arcade-rocket { translate: var(--rocket-x) var(--rocket-y); }
.arcade-reel-pending { display: none; }
.arcade-rocket-flame { transform-box: fill-box; transform-origin: center top; }
.arcade-stage.is-won .arcade-slot-light { filter: drop-shadow(0 0 4px #ffcb71); }

/* The same loops cover signing, submission and confirmation. A slower response
   changes the status text without resetting these animations. */
.is-drawing .arcade-coin { animation: arcade-coin-flip .64s ease-in-out infinite; }
.is-drawing .arcade-coin-heads { animation: arcade-coin-faces .64s step-end infinite; }
.is-drawing .arcade-coin-tails { animation: arcade-coin-faces .64s -.32s step-end infinite; }
.is-drawing .arcade-slot-light { animation: arcade-slot-chase .7s ease-in-out infinite; }
.is-drawing .arcade-reel-strip { animation: arcade-reel-spin .44s linear infinite; }
.is-drawing .arcade-die { animation: arcade-dice-tumble .72s ease-in-out infinite; }
.is-drawing .arcade-die-second { animation-delay: -.13s; }
.is-drawing .arcade-wheel { animation: arcade-wheel-spin .8s linear infinite; }
.is-drawing .arcade-rocket { animation: arcade-rocket-ignition .56s ease-in-out infinite; }
.is-drawing .arcade-rocket-flame { animation: arcade-rocket-flame .24s ease-in-out infinite alternate; }
.arcade-lottery-drum { transform-origin: 280px 150px; }
.is-drawing .arcade-lottery-drum { animation: arcade-lottery-spin .94s linear infinite; }

.is-drawing .arcade-wheel-pointer { visibility: hidden; }

.is-settled .arcade-coin { animation: arcade-coin-land .22s cubic-bezier(.18, .8, .36, 1) both; }
.is-settled .arcade-reel-face { animation: arcade-reel-stop .16s var(--reel-delay) both; }
.is-settled .arcade-die { animation: arcade-dice-land .2s ease-out both; }
.is-settled .arcade-die-second { animation-delay: 30ms; }
.is-settled .arcade-wheel { animation: arcade-wheel-land .25s cubic-bezier(.16, .79, .37, 1) both; }
.is-settled .arcade-wheel-pointer { animation: arcade-pointer-reveal .15s .16s both; }
.is-settled .arcade-rocket { animation: arcade-rocket-flight .34s linear both; }
.is-settled .arcade-flight-line { animation: arcade-flight-line .34s linear both; stroke-dasharray: 1; }
.is-settled .arcade-flight-fill { animation: arcade-pointer-reveal .22s .12s both; }
.is-settled .arcade-drawn-ball { animation: arcade-drawn-ball .27s cubic-bezier(.15, .81, .38, 1) both; }

@keyframes arcade-coin-flip {
  0%, 100% { transform: translateY(0) scaleX(1) rotate(-5deg); }
  25%, 75% { transform: translateY(-26px) scaleX(.16) rotate(3deg); }
  50% { transform: translateY(-38px) scaleX(-1) rotate(-4deg); }
}

@keyframes arcade-coin-faces {
  0%, 75% { visibility: visible; }
  25% { visibility: hidden; }
}

@keyframes arcade-coin-land {
  0% { transform: translateY(-15px) scaleX(.25) rotate(-5deg); }
  72% { transform: translateY(2px) scale(1.02, .97); }
  100% { transform: none; }
}

@keyframes arcade-slot-chase {
  0%, 60%, 100% { opacity: .35; }
  25% { opacity: 1; }
}

@keyframes arcade-reel-spin {
  from { transform: translateY(-220px); }
  to { transform: translateY(0); }
}

@keyframes arcade-reel-stop {
  0% { transform: translateY(-16px); opacity: .62; }
  78% { transform: translateY(3px); opacity: 1; }
  100% { transform: translateY(0); opacity: 1; }
}

@keyframes arcade-dice-tumble {
  0%, 100% { transform: translateY(0) rotate(-8deg); }
  42% { transform: translateY(-31px) rotate(56deg); }
}

@keyframes arcade-dice-land {
  0% { transform: translateY(-11px) rotate(-10deg); }
  72% { transform: translateY(1px) rotate(3deg); }
  100% { transform: none; }
}

@keyframes arcade-wheel-spin {
  from { rotate: var(--wheel-turn); }
  to { rotate: calc(var(--wheel-turn) + 360deg); }
}

@keyframes arcade-wheel-land {
  from { rotate: var(--wheel-land-from); }
  to { rotate: var(--wheel-turn); }
}

@keyframes arcade-pointer-reveal {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes arcade-rocket-ignition {
  0%, 100% { transform: none; }
  25% { transform: translate(2px, -1px) rotate(-2deg); }
  70% { transform: translate(-1px, -2px) rotate(2deg); }
}

@keyframes arcade-rocket-flame {
  from { scale: .75 .65; }
  to { scale: 1 1.15; }
}

@keyframes arcade-rocket-flight {
  0% { translate: 34px 174px; }
  25% { translate: calc(34px + (var(--rocket-x) - 34px) * .25) calc(174px + (var(--rocket-y) - 174px) * .0625); }
  50% { translate: calc(34px + (var(--rocket-x) - 34px) * .50) calc(174px + (var(--rocket-y) - 174px) * .25); }
  75% { translate: calc(34px + (var(--rocket-x) - 34px) * .75) calc(174px + (var(--rocket-y) - 174px) * .5625); }
  100% { translate: var(--rocket-x) var(--rocket-y); }
}

@keyframes arcade-flight-line {
  from { stroke-dashoffset: 1; }
  to { stroke-dashoffset: 0; }
}

@keyframes arcade-lottery-spin {
  to { transform: rotate(360deg); }
}

@keyframes arcade-drawn-ball {
  0% { transform: translate(-34px, -19px) scale(.8); opacity: 0; }
  75% { transform: translate(2px, -4px); opacity: 1; }
  100% { transform: none; }
}

@media (max-width: 550px) {
  .arcade-rule { font-size: 24px; }
  .arcade-stage { height: clamp(246px, 66vw, 328px); }

  .arcade-scene {
    width: calc(100% + 42px);
    max-width: none;
    justify-self: center;
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-drawing .arcade-reel-strip { display: none; }
  .is-drawing .arcade-reel-pending { display: block; }
  .is-drawing .arcade-coin { transform: translateY(-12px) scaleX(.24) rotate(-5deg); }
  .is-drawing :is(.arcade-coin-heads, .arcade-coin-tails) { visibility: hidden; }

  .arcade-stage *,
  .arcade-stage *::before,
  .arcade-stage *::after {
    animation: none !important;
  }
}
</style>
