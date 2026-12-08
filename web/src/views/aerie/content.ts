// Hyvra supplementary architecture copy, adapted to Aerie's original timeline.
export const BRAND = {name: 'Hyvra', tagline: 'Perspective', email: 'Open your dashboard'};
export type Beat = {id: string; t: [number, number]; kind: 'center' | 'right' | 'big' | 'top' | 'bottom' | 'split'; lines: string[]; icon?: 'eagle' | 'eagle2' | 'eye' | 'feather' | 'star'; small?: string; hairs?: [number, number][]};
export const BEATS: Beat[] = [
 {id:'b1',t:[0.04,1.35],kind:'center',icon:'eagle',lines:['Behind every action,','a clearer *record.*'],hairs:[[300,30],[480,-40]]},
 {id:'b2',t:[1.95,3.1],kind:'right',lines:['your account,','your limits,','*your choice.*','Every route','has a purpose,','every step a *record.*'],hairs:[[230,90],[300,60],[260,40],[400,-30],[330,20],[520,-120]]},
 {id:'b3',t:[3.55,4.72],kind:'big',small:'built for',lines:['control.']},
 {id:'b4',t:[5.02,5.96],kind:'center',icon:'eagle2',lines:['A system shaped','*around* you.'],hairs:[[300,20],[360,-30]]},
 {id:'b5a',t:[6.06,6.42],kind:'big',lines:['Ownership']},
 {id:'b5b',t:[6.52,6.92],kind:'big',lines:['Limits']},
 {id:'b5c',t:[7.02,7.48],kind:'big',lines:['Records']},
 {id:'b6',t:[8.3,9.72],kind:'top',icon:'star',lines:['The details *matter.*','Who controls funds.','How limits *work.*','What is *recorded.*','Where rewards go.'],hairs:[[280,0],[260,0],[300,-10],[300,10]]},
 {id:'b9',t:[13.42,14.45],kind:'top',lines:['Explore the *architecture*','behind the experience.']},
 {id:'b10',t:[17.98,18.72],kind:'split',small:'A balance is only one part of the picture.',lines:['See the route.','Understand the *rules.*'],hairs:[[680,-40],[560,-20]]},
 {id:'b11',t:[19.22,19.72],kind:'bottom',lines:['Your account. Your limits.','A clearer view of','every *next step.*'],hairs:[[700,-40],[600,-30]]},
];
export const HEADING = {small:'The design behind Hyvra',big:'A *clearer* system.'};
export const PRINCIPLES = [
 {title:'Separate *the balances*',body:['Your smart-account balance stays','under your control until a reload','fills. Card funds then sit with the','card program, outside the account.']},
 {title:'Limit *each permission*',body:['An auto-reload session key can','only reload your own card, within','the signed policy. It cannot','spend freely from your account.']},
 {title:'Publish *the allocation*',body:['Weekly reward runs publish their','transaction references and each','account’s allocation in a public','Merkle file. Follow the records.']},
 {title:'Keep *a fallback*',body:['Failed delivery does not erase','the allocation. The design carries','it into a claimable USDC balance','for a later reward epoch.']},
];
export const PRINCIPLES_T: [number,number] = [10.55,13.45];
export type Case = {id:string;client:string;title:string;year:string;role:string;summary:string;facts:[string,string][];elev:string};
export const CASES: Case[] = [
 {id:'ownership',client:'Account ownership',title:'One address',year:'Architecture',role:'Elysium · HyperEVM',elev:'01 / Account',summary:'The account design uses the same deterministic factory address on Elysium and HyperEVM. This gives your smart account the same address on both chains. HyperEVM deployment is sponsored when you first need to move assets there.',facts:[['Account','Kernel v3'],['Access','Passkey'],['Address','Same']]},
 {id:'limits',client:'Permission boundaries',title:'Defined limits',year:'Controls',role:'Reload escrow · Session keys',elev:'02 / Limits',summary:'The reload policy limits the card reference, floor, target, daily cap and maximum per reload. Session permission expires after 90 days. The escrow has only fill or refund outcomes; its design uses a 15-minute default timeout for unfilled reloads.',facts:[['Session','90 days'],['Timeout','15 min'],['Outcomes','2']]},
 {id:'allocation',client:'Reward funding',title:'Follow the fees',year:'Allocation',role:'Fee splitter · Reward vault',elev:'03 / Funding',summary:'Collected fee margins fund the reward system: 80% to the reward pool, 10% to treasury, 5% to the tier-perk program and 5% to the burn route. Rewards are not funded from user balances. If a weekly pool falls short, allocations scale down proportionately.',facts:[['Rewards','80%'],['Treasury','10%'],['Perks / burn','5% / 5%']]},
 {id:'delivery',client:'Delivery safeguards',title:'A recorded route',year:'Delivery',role:'Epoch files · Retry handling',elev:'04 / Records',summary:'The distributor checks that purchased assets cover published totals. A 24-hour veto window precedes claims; published allocations cannot be edited in that window. HyperCore delivery retries are tracked by account and epoch. After three failed attempts, the amount moves to a USDC allocation on Elysium.',facts:[['Review','24 hours'],['Retries','3'],['Fallback','USDC']]},
 {id:'address',client:'Destination control',title:'Your signature',year:'Account link',role:'HyperCore address registry',elev:'05 / Destination',summary:'The address-link design requires a signature from the destination address, proving control without sharing its private key. Unlinking is immediate. A replacement address has a 72-hour delay, with affected rewards held in USDC while the change is pending.',facts:[['Ownership','Signed'],['Changes','72 hours'],['Unlink','Immediate']]},
 {id:'eligibility',client:'Reward availability',title:'Clear boundaries',year:'Eligibility',role:'HyperEVM · Asset allowlist',elev:'06 / Eligibility',summary:'Stock-token rewards depend on an approved asset list, route readiness and regional eligibility. The product policy excludes the US, UK, Switzerland, Singapore and sanctioned regions from this option. Tokens are not shares and provide no shareholder rights. If eligibility fails, the reward allocation falls back to USDC.',facts:[['Assets','Allowlisted'],['Route','HyperEVM'],['Fallback','USDC']]},
];
/** Inline pixel icons (12×12), drawn as SVG rects. */
export const ICONS: Record<string, string[]> = {
  eagle: ['............', '............', '#..........#', '##........##', '###..##..###', '.####..####.', '..########..', '....####....', '.....##.....', '....####....', '...##..##...', '............'],
  eagle2: ['............', '.....##.....', '....####....', '#...####...#', '##.######.##', '############', '.##########.', '...######...', '....####....', '...##..##...', '..##....##..', '............'],
  eye: ['............', '....####....', '..##....##..', '.#...##...#.', '#...####...#', '#..##..##..#', '#..##..##..#', '#...####...#', '.#...##...#.', '..##....##..', '....####....', '............'],
  feather: ['..........##', '.........###', '........####', '.......####.', '......####..', '.....####...', '....####....', '...####.....', '..####......', '..###.......', '.#..........', '#...........'],
  star: ['.....##.....', '.....##.....', '.....##.....', '....####....', '..########..', '############', '############', '..########..', '....####....', '.....##.....', '.....##.....', '.....##.....'],
};
