/**
 * Auto-populate corpora and the pure bank planner.
 *
 * Eight ways to fill a bank with something worth pressing. Six are written
 * corpora: sci-fi (announcements from a transit system that has stopped
 * caring), radio (procedure-speak), litany, empathy, deep time and anomaly.
 * Two are generated: alien (invented speech assembled from syllables, so it
 * never runs out) and numbers (a numbers-station broadcast assembled from a
 * closed vocabulary).
 *
 * Everything here is a pure function of `(mode, rng)`. No store, no DOM, no
 * audio: `planPopulate` returns sixteen `{ text, presetId }` pairs and the
 * caller decides what to do with them. That makes the feature testable without
 * a board, and lets the UI layer own the confirm gesture and the write path.
 *
 * Two writing rules the corpora hold to, both for the synths' sake:
 *
 *  1. All caps, matching every other piece of copy in this app.
 *  2. No digits. SAM and meSpeak read numerals inconsistently ("147.550" comes
 *     out as anything from a date to silence), so every figure is spelled out
 *     the way a radio operator says it anyway.
 *
 * The lines are original to this project. Nothing here is quoted or adapted
 * from a film, book, game or song.
 *
 * (This module reaches up into `ui/voicePresets` for the voice table. That
 * table is pure data with no DOM behind it, and keeping `planPopulate` a
 * function of nothing but a mode and an rng is worth the layering wrinkle.)
 */

import {
  BANK_SIZE,
  PAD_COUNT,
  defaultBoardState,
  type Board,
  type Pad,
  type PadId,
  type SequencerPattern,
} from '../state';
import { VOICE_PRESETS, presetById, presetFields, type VoicePreset } from '../ui/voicePresets';
import type { Rng } from '../util/rng';

/**
 * Haunted transit. The register is a public-address system reading out facts
 * that should alarm someone, in the tone of a delayed departure.
 */
export const SCIFI_LINES: readonly string[] = [
  'THE NIGHT SHUTTLE IS NOW BOARDING ON PLATFORM NINE',
  'OUTBOUND TRANSIT LEAVES WHEN THE LIGHTS GO AMBER',
  'THE ARRIVALS HALL IS CLOSED UNTIL THE SWEEP IS FINISHED',
  'THE LAST FERRY OFF THIS ROCK HAS ALREADY GONE',
  'THE DEPARTURE WINDOW OPENS IN FOUR MINUTES',
  'PASSENGERS WITHOUT PAPERS WILL REMAIN ON THE PLATFORM',
  'YOUR CONNECTION HAS BEEN REROUTED THROUGH THE LOWER DECKS',
  'TRANSIT SEVEN IS DELAYED BY DEBRIS IN THE APPROACH',
  'AIRLOCK THREE IS CYCLING, STAND CLEAR OF THE SEAL',
  'DO NOT ENTER THE AIRLOCK WHILE THE LAMP IS RED',
  'DECK ELEVEN IS SEALED, BREATHE THROUGH THE MASK',
  'PRESSURE ON DECK TWO IS FALLING SLOWLY',
  'THE OUTER DOOR HAS NOT ANSWERED IN SIX HOURS',
  'CARGO BAY FOUR IS ACCEPTING SEALED CRATES ONLY',
  'UNCLAIMED CARGO WILL BE VENTED AT THE END OF SHIFT',
  'THE MANIFEST DOES NOT MATCH THE MASS ON THE PLATE',
  'SOMETHING IN THE HOLD IS MOVING BETWEEN COUNTS',
  'QUARANTINE LEVEL IS NOW RED, DO NOT REMOVE YOUR MASK',
  'REPORT ANY CREW MEMBER WHO HAS STOPPED BLINKING',
  'THE MEDICAL DECK IS NO LONGER ACCEPTING WALK-INS',
  'YOUR EXPOSURE HAS BEEN LOGGED, PLEASE REMAIN CALM',
  'CURFEW BEGINS WHEN THE CORRIDOR LAMPS TURN BLUE',
  'REMAIN INDOORS UNTIL THE SIRENS HAVE FINISHED',
  'MOVEMENT AFTER CURFEW IS RECORDED AND REVIEWED',
  'CURFEW HAS BEEN EXTENDED BY ORDER OF THE STATION',
  'THE REACTOR CORE IS WITHIN TOLERANCE FOR NOW',
  'COOLANT PRESSURE HAS DROPPED FOR THE THIRD TIME TODAY',
  'THE CORE IS SINGING AGAIN, PLEASE IGNORE IT',
  'WE HAVE BEEN DRIFTING FOR ELEVEN DAYS',
  'NAVIGATION HAS LOST THE STATION AGAIN',
  'OUR HEADING IS CORRECT, OUR DESTINATION IS NOT',
  'THE STARS OUTSIDE DO NOT MATCH THE CHART',
  'HOLD YOUR IDENTITY CHIP AGAINST THE READER',
  'SLEEP CYCLE BEGINS IN TEN MINUTES, THE LIGHTS WILL FALL',
  'RATION CARDS ARE VALID FOR ONE MORE SHIFT',
  'THE COLONY BOARD THANKS YOU FOR YOUR PATIENCE',
  'GRAVITY WILL BE REDUCED DURING THE MAINTENANCE HOUR',
  'WATER RECLAMATION IS RUNNING AT HALF CAPACITY',
  'DO NOT LOOK DIRECTLY INTO THE SIGNAL ARRAY',
  'ALL PERSONNEL ARE ACCOUNTED FOR, INCLUDING THE EXTRA ONE',
  'THE OBSERVATION DECK IS CLOSED, THE VIEW IS UNCHANGED',
  'CRYO BAY SIX HAS OPENED WITHOUT AUTHORIZATION',
  'THE STATION WILL CONTINUE WITHOUT YOU',
  'THE ELEVATOR TO THE SURFACE IS OUT OF SERVICE INDEFINITELY',
  'WELCOME BACK, YOUR CABIN HAS BEEN REASSIGNED',
  'THE VOICE YOU ARE HEARING WAS RECORDED BY SOMEONE ELSE',
  'I HAVE BEEN READING THIS LIST FOR NINE YEARS',
  'THE COMMISSARY IS OPEN AND TAKES ONLY SHIFT CREDIT',
  'YOUR SLEEP DEBT MAY BE SETTLED AT THE PURSER WINDOW',
  'SURFACE TEAMS, THE WEATHER HAS DECIDED AGAINST YOU',
  'THE DOWNWELL CAR IS FULL, WALK IF YOU MUST',
  'MAINTENANCE, DISREGARD THE PREVIOUS ANNOUNCEMENT',
  'STAFF ONLY, THE COUNT IS WRONG AGAIN ON DECK SEVEN',
  'BIRTHDAYS THIS SHIFT, NONE. THAT IS CORRECT.',
  'LOST AND FOUND HAS A COAT NOBODY CAME BACK FOR',
  'CLEAR THE SEAL. NOW.',
  'ALL DECKS, SILENT HOUR.',
  'SEAL YOUR MASK.',
];

/**
 * Procedure-speak. Net discipline, phonetics, spelled-out frequencies, met
 * reports and drill traffic, in the flat cadence of someone reading a form.
 */
export const RADIO_LINES: readonly string[] = [
  'RADIO CHECK, HOW DO YOU READ, OVER',
  'READING YOU FIVE BY FIVE, OVER',
  'SIGNAL IS WEAK AND UNREADABLE, SAY AGAIN',
  'SWITCHING TO CHANNEL NINER, STANDING BY',
  'NEGATIVE, THAT IS NOT MY CALLSIGN',
  'STATION CALLING, IDENTIFY YOURSELF',
  'ALL STATIONS, ALL STATIONS, THIS IS CONTROL',
  'BREAK BREAK, PRIORITY TRAFFIC ON THIS NET',
  'SQUELCH IS OPEN, I AM HEARING NOTHING BUT HASH',
  'ADJUST YOUR SQUELCH AND TRY AGAIN',
  'YOU ARE BROKEN AND DISTORTED, CHANGE ANTENNAS',
  'STAND BY ONE, I AM COPYING YOUR TRAFFIC',
  'SAY AGAIN ALL AFTER DELTA',
  'I SPELL, ALPHA BRAVO CHARLIE DELTA',
  'AUTHENTICATE ECHO FOXTROT, OVER',
  // Q-prefixes are reserved for Q-codes and allocated to no country, so this
  // callsign cannot belong to a real licensee the way a 1x2 like K7TZ can.
  'MY CALLSIGN IS QUEBEC ZERO ZERO ZULU',
  'CONFIRM YOUR POSITION IN GRID SIERRA FOUR',
  'WORKING FREQUENCY IS ONE FOUR SEVEN DECIMAL FIVE FIVE ZERO',
  'SHIFT TO THE SECONDARY FREQUENCY IN TWO MINUTES',
  'TRANSMITTING ON LOW POWER, EXPECT FADE',
  'MONITOR THE CALLING FREQUENCY AND DO NOT TRANSMIT',
  'THE REPEATER IS DOWN, WE ARE SIMPLEX FROM NOW ON',
  'PROPAGATION IS POOR, TRY AGAIN AFTER SUNSET',
  'THIS IS A DRILL, MAYDAY PRACTICE ONLY, NO EMERGENCY',
  'MAYDAY EXERCISE COMPLETE, RESUME NORMAL TRAFFIC',
  'PAN PAN, PAN PAN, WE HAVE A MECHANICAL FAULT',
  'DISTRESS TRAFFIC HAS ENDED, THE CHANNEL IS CLEAR',
  'TIME CHECK, ZERO TWO THIRTY ZULU',
  'MET REPORT, WIND ZERO NINE ZERO AT TWELVE KNOTS',
  'VISIBILITY ONE MILE IN BLOWING DUST',
  'CEILING IS BROKEN AT TWO THOUSAND FEET',
  'BAROMETER FALLING, EXPECT WEATHER BY MIDNIGHT',
  'TEMPERATURE MINUS ELEVEN, DEW POINT MINUS FOURTEEN',
  'THE APPROACH LIGHTS ARE UNSERVICEABLE, USE CAUTION',
  'READ BACK CORRECT, MAINTAIN PRESENT HEADING',
  'CORRECTION, THE LAST GROUP WAS SENT IN ERROR',
  'WORDS TWICE, THE PATH IS MARGINAL',
  'NOTHING HEARD, I WILL TRY AGAIN ON THE HOUR',
  'RELAY MY MESSAGE TO ANY STATION THAT ANSWERS',
  'CHECKING IN AS DIRECTED, NOTHING TO REPORT',
  'NET CONTROL IS CLOSING THIS NET AT THE TOP OF THE HOUR',
  'THE ANTENNA IS ICED, EXPECT REDUCED RANGE',
  'BATTERY IS LOW, THIS WILL BE MY LAST TRANSMISSION',
  'HOLD YOUR TRAFFIC, I HAVE A STATION IN DISTRESS',
  'THERE IS A CARRIER ON THIS CHANNEL AND NO ONE ON IT',
  'SOMEONE IS BREATHING ON THE NET. IDENTIFY.',
  'I HAVE YOUR SIGNAL BUT NOT YOUR WORDS',
  'LAST STATION, YOU SENT A CALLSIGN THAT IS RETIRED',
  'THE BEACON IS STILL RUNNING. THE CREW IS NOT.',
  'SAY AGAIN. SAY AGAIN.',
  'NEGATIVE CONTACT.',
  'CLOSING DOWN. OUT.',
];

/**
 * Ritual self-command in a desert-survival register: water discipline,
 * stillness, the body held as an instrument, and foresight as a debt rather
 * than a gift. Every line is written for this board; none is lifted from any
 * novel.
 */
export const LITANY_LINES: readonly string[] = [
  'I GIVE THE DESERT MY NAME AND ASK FOR NOTHING BACK',
  'MY BREATH IS COUNTED, MY WATER IS COUNTED, I AM COUNTED',
  'STILLNESS FIRST, THEN THE STEP, THEN THE STILLNESS AGAIN',
  'I DO NOT SPEND WATER ON GRIEF',
  'THE BODY IS AN INSTRUMENT AND I AM THE HAND UPON IT',
  'WHAT I SEE AHEAD HAS ALREADY COST ME',
  'I HOLD THE HOUR BEFORE IT ARRIVES AND IT BURNS',
  'LET MY PULSE SLOW UNTIL THE SAND FORGETS ME',
  'EVERY BREATH RETURNED IS A DEBT REPAID',
  'I WILL NOT WEEP WHERE THE SAND CAN DRINK IT',
  'THE ONE WHO HURRIES HAS ALREADY BEEN HEARD',
  'MY HEART IS SLOW AND MY HANDS ARE SLOWER',
  'I WALK AS THE DUNE WALKS, WITHOUT INTENTION',
  'THE FUTURE IS A ROOM I HAVE STOOD IN TOO LONG',
  'I HAVE SEEN THE DOOR AND I OPEN IT ANYWAY',
  'FEAR ARRIVES, IS NAMED, AND IS SET DOWN',
  'I NAME THE THING THAT SHAKES ME AND IT GROWS SMALL',
  'MY MIND IS A VESSEL AND I HAVE SEALED IT',
  'NOTHING LEAVES THIS BODY THAT I DID NOT RELEASE',
  'I MEASURE THE DAY IN SWALLOWS',
  'MY SUIT RECLAIMS WHAT MY BODY WOULD WASTE',
  'I OWE THE SAND ONE DEATH AND I AM NOT LATE',
  'BEFORE I MOVE I ASK THE GROUND FOR PERMISSION',
  'THE DESERT KEEPS ITS PROMISES, ALL OF THEM',
  'I AM AWAKE INSIDE THE HOUR THAT HAS NOT COME',
  'I SWALLOW THE CRY AND THE CRY BECOMES WATER',
  'THE SLOW BREATH IS THE ONLY ARGUMENT I WIN',
  'LET THE WIND TAKE MY TRACKS AND MY REPUTATION',
  'I AM SMALL, THE DUNE IS PATIENT, WE AGREE',
  'MY HANDS ARE STEADY BECAUSE I HAVE DECIDED THEY ARE',
  'THE FLESH OBEYS OR THE FLESH IS LEFT BEHIND',
  'I DRINK WHAT I AM GIVEN AND RETURN WHAT I CAN',
  'I CARRY TOMORROW AND IT IS HEAVIER THAN WATER',
  'SILENCE IS A DISCIPLINE AND NOISE IS A LEAK',
  'I AM THE QUIET BETWEEN TWO FOOTFALLS',
  'MY THIRST IS INFORMATION, NOT AN EMERGENCY',
  'I SET DOWN THE HOUR I CANNOT CARRY',
  'THE SAND HAS COUNTED ME AND FOUND ME ACCEPTABLE',
  'I MOVE WHEN MOVING COSTS LESS THAN WAITING',
  'MY NAME IS A SOUND THE WIND HAS NOT LEARNED',
  'I AM HOLLOW AND THEREFORE I DO NOT BREAK',
  'THE VISION OFFERED ME A KINDNESS AND I REFUSED IT',
  'I RETURN MY WATER TO THE TRIBE, ALL OF IT',
  'STAND UNTIL STANDING IS THE SAME AS RESTING',
  'I AM STILL, I AM DRY, I AM READY',
  'DRINK. WAIT. DRINK AGAIN WHEN THE SHADOW MOVES.',
  'THE DUNE DOES NOT ARGUE AND IT ALWAYS ARRIVES',
  'ASK THE WIND NOTHING. IT ANSWERS EVERYONE.',
  'COUNT WHAT LEAVES YOU. COUNT WHAT RETURNS.',
  'GIVE THE HOUR YOUR ATTENTION AND NOT YOUR FEAR',
  'BREATHE. THEN DECIDE.',
  'SLOW IS A CHOICE.',
  'NOTHING WASTED. NOTHING OWED.',
];

/**
 * Interrogation. The register suits the board's amber CRT look: original
 * small-animal hypotheticals and small domestic wrongnesses, cut with the flat
 * biometric asides of someone reading an instrument while you answer.
 */
export const EMPATHY_LINES: readonly string[] = [
  'A MOTH BEATS ITSELF AGAINST YOUR LAMP. DO YOU TURN IT OFF?',
  'PUPIL RESPONSE NOTED. PLEASE ANSWER THE QUESTION.',
  'YOU FIND A BIRD ON THE PATH. IT IS STILL WARM. CONTINUE.',
  'YOUR HEART RATE IS INTERESTING. WE WILL COME BACK TO THAT.',
  'A DOG WATCHES YOU EAT. YOU DO NOT SHARE. WHY NOT?',
  'BLINK RATE HAS DROPPED. ARE YOU COMFORTABLE?',
  'SOMEONE LEFT A FISH TANK RUNNING IN AN EMPTY FLAT.',
  'YOU STEP ON A SNAIL IN THE DARK. DESCRIBE THE SOUND.',
  'CAPILLARY DILATION IS WITHIN RANGE. FOR NOW.',
  'A CHILD OFFERS YOU SOMETHING DEAD IN BOTH HANDS.',
  'THE ROOM IS COLD. YOU HAVE NOT MENTIONED IT.',
  'A CAT SLEEPS ON A MACHINE KEEPING SOMEONE ALIVE.',
  'YOUR ANSWER TOOK FOUR SECONDS. THE AVERAGE IS ONE.',
  'YOU ARE HOLDING A BOX WITH SOMETHING ALIVE INSIDE.',
  'RESPIRATION HAS CHANGED. PLEASE KEEP SPEAKING.',
  'AN INSECT IS DROWNING IN YOUR GLASS. YOU ARE THIRSTY.',
  'YOU HEAR AN ANIMAL UNDER THE FLOOR. IT STOPS WHEN YOU MOVE.',
  'NO FLUCTUATION AT ALL. THAT IS ALSO A RESULT.',
  'A HORSE STANDS IN A FIELD IN THE RAIN. GO ON.',
  'YOU ARE GIVEN A KITTEN AND AN ADDRESS. YOU GO.',
  'GALVANIC RESPONSE LOGGED. YOU MAY LOWER YOUR HAND.',
  'THE MOUSE IN THE TRAP IS NOT DEAD YET. IT IS MORNING.',
  'YOU SMELL SOMETHING BURNING. NOBODY ELSE REACTS.',
  'YOUR PUPILS DID NOT MOVE. ASK ME WHY THAT MATTERS.',
  'A NEIGHBOR IS CRYING THROUGH THE WALL. YOU TURN UP THE RADIO.',
  'THERE IS A HAND PRINT ON THE INSIDE OF THE WINDOW.',
  'YOU KEEP A PHOTOGRAPH OF SOMEONE YOU CANNOT NAME.',
  'AN OLD MAN FEEDS PIGEONS. ONE OF THEM IS PLASTIC.',
  'YOU WAKE AND THE DOOR IS OPEN. YOU CLOSE IT. WHY?',
  'SWEAT ONSET AT THE FOREHEAD. NOTED WITHOUT COMMENT.',
  'A LAMB IS BORN IN A ROOM WITH NO WINDOWS.',
  'YOU ARE ASKED TO NAME AN ANIMAL. YOU HESITATE.',
  'THE TANK IS EMPTY BUT THE FILTER IS STILL RUNNING.',
  'MICRO EXPRESSION AT THE MOUTH. WE WILL NOT DISCUSS IT.',
  'SOMEONE BURIED A TOY IN THE GARDEN. YOU DIG.',
  'A WASP IS WALKING ON YOUR HAND. YOU DO NOT MOVE.',
  'YOUR VOICE DROPPED A SEMITONE. SAY IT AGAIN.',
  'THE ANIMAL IN THE CAGE HAS LEARNED YOUR FOOTSTEPS.',
  'YOU ARE ASKED TO CHOOSE ONE. BOTH ARE STILL BREATHING.',
  'YOU DESCRIBED THE WEATHER. I ASKED ABOUT YOUR SISTER.',
  'A BEE IS IN THE CAR WITH YOU AT SPEED. DECIDE.',
  'TEAR DUCT ACTIVITY WITHOUT EMOTION. UNUSUAL.',
  'YOU FIND A NEST IN THE ENGINE. THE CAR MUST GO OUT.',
  'THE QUESTION WAS NOT DIFFICULT. YOUR HANDS DISAGREE.',
  'A FLY IS ON THE MIRROR. YOU LOOK AT THE FLY.',
  'THAT ANSWER WAS REHEARSED. TELL ME THE OTHER ONE.',
  'THANK YOU. THAT CONCLUDES THE VOLUNTARY PORTION.',
  'THE DOG IS OLD AND IT IS YOUR TURN TO DECIDE. WELL?',
  'WHY DID YOU LOOK AT THE DOOR JUST THEN?',
  'YOU SAID WE. WHO ELSE IS IN THAT MEMORY?',
  'A JAR OF BEES SITS ON THE TABLE. OPEN IT?',
  'HEART RATE. AGAIN.',
  'STOP SMILING.',
  'THAT IS NOT AN ANSWER.',
];

/**
 * Nuclear semiotics: a warning written for people ten thousand years out, about
 * something buried that has to stay buried. The hard part is saying "danger" to
 * a reader who shares no language, symbols or institutions with you, so the
 * voice is flat, repetitive and stripped of anything that could be mistaken for
 * a monument. Nothing here is quoted from the published marker studies.
 */
export const DEEP_TIME_LINES: readonly string[] = [
  'YOU HAVE NOT FOUND A TOMB. THERE IS NOTHING TO TAKE.',
  'THE DANGER IS STILL HERE AND IT IS STILL AWAKE',
  'IT DOES NOT GLOW. IT DOES NOT SMELL. IT STILL KILLS.',
  'WE PUT THIS BELOW THE GROUND ON PURPOSE',
  'DO NOT DIG. DO NOT DRILL. DO NOT DRINK THE WATER.',
  'THE SICKNESS TAKES YEARS. YOU WILL NOT BLAME US.',
  'WE ARE THE PEOPLE WHO MADE IT. WE ARE LONG GONE.',
  'THIS MARK MEANS TURN AROUND. IT DOES NOT MEAN TREASURE.',
  'COUNT THE GENERATIONS SINCE THIS WAS SEALED. KEEP COUNTING.',
  'WHAT IS UNDER YOU HARMED PEOPLE WHO UNDERSTOOD IT',
  'WE COULD NOT DESTROY IT SO WE HID IT FROM OURSELVES',
  'THE SOIL IS NOT SAFE FOR CROPS AND WILL NOT BECOME SAFE',
  'IF YOU CAN READ THIS, TELL THE OTHERS TO LEAVE',
  'NO ONE IS BURIED HERE. SOMETHING ELSE IS.',
  'THIS IS NOT A SHRINE AND WE WERE NOT PROUD',
  'THE WARNING IS THE ONLY THING WE LEFT DELIBERATELY',
  'THE HARM CANNOT BE SEEN, HEARD, OR TASTED',
  'IT STAYS DANGEROUS LONGER THAN YOUR LANGUAGE WILL LAST',
  'WE MEASURED THIS IN THOUSANDS OF YEARS, NOT LIFETIMES',
  'DO NOT MOVE THESE STONES TO BUILD WITH THEM',
  'THE GROUND HERE WAS DELIBERATELY MADE UGLY',
  'WE SPOILED THIS PLACE SO YOU WOULD NOT WANT IT',
  'THE MACHINES THAT MADE IT ARE BURIED WITH IT',
  'YOUR TOOLS ARE ENOUGH TO REACH IT. THAT IS THE PROBLEM.',
  'THERE IS NO CURE FOR WHAT IS DOWN THERE',
  'LEAVE QUICKLY AND CARRY NOTHING AWAY WITH YOU',
  'THE DEEPER YOU GO THE WORSE IT BECOMES',
  'WE WROTE THIS IN SEVEN LANGUAGES AND EXPECTED ALL TO FAIL',
  'THE ANIMALS AVOID THIS PLACE. FOLLOW THEM.',
  'IT WAS USEFUL TO US FOR A VERY SHORT TIME',
  'THE SEALS WILL FAIL ONE DAY. NOT YET. NOT BECAUSE OF YOU.',
  'DO NOT SETTLE WITHIN SIGHT OF THESE MARKERS',
  'THE EMPTINESS AROUND YOU IS INTENTIONAL',
  'NOTHING HERE WAS BUILT TO BE ADMIRED',
  'ASK WHY THE FIELDS STOP AT THAT LINE',
  'IF THE MARKERS ARE GONE, THE DANGER IS NOT',
  'WE CHOSE A PLACE WITH NO WATER AND NO REASON TO COME',
  'DO NOT TAKE THE METAL. IT REMEMBERS.',
  'THIS PLACE WAS CLOSED BY PEOPLE WHO UNDERSTOOD IT',
  'GO BACK THE WAY YOU CAME AND TELL THEM WHY',
  'IF YOUR CHILDREN DIG HERE, YOU FAILED THEM',
  'THE SPIKES ABOVE YOU ARE NOT ART. THEY ARE A FENCE.',
  'WE BUILT NOTHING BEAUTIFUL AND THAT WAS THE PLAN',
  'TASTE NOTHING. BURN NOTHING. TAKE NOTHING.',
  'TURN AROUND.',
  'THIS IS NOT A DOOR.',
  'GO. TELL OTHERS.',
];

/**
 * Containment log. Flat clinical entries about something that will not behave,
 * written by staff who record rather than react; the horror is in what the form
 * has no field for. Generic observation register: no borrowed classification
 * schemes, numbering or house style.
 */
export const ANOMALY_LINES: readonly string[] = [
  'THE OBJECT HAS MOVED THREE METERS SINCE THE LAST ENTRY',
  'NO PERSONNEL ENTERED THE ROOM DURING THIS PERIOD',
  'THE SURFACE TEMPERATURE FELL AGAIN WITH NO SOURCE REMOVED',
  'IT IS WARM ON THE SIDE FACING THE DOOR',
  'OBSERVATION SUSPENDED AT THE REQUEST OF THE OBSERVER',
  'THE MASS INCREASED BY NINE GRAMS OVERNIGHT',
  'CAMERA TWO SHOWS THE ROOM EMPTY. CAMERA ONE DOES NOT.',
  'THE SAMPLE RETURNED TO ITS ORIGINAL SHAPE UNASSISTED',
  'STAFF REPORT A SMELL OF RAIN INSIDE A SEALED CHAMBER',
  'IT RESPONDS TO BEING COUNTED',
  'THE COUNT WAS ELEVEN THIS MORNING AND IS TWELVE NOW',
  'NO GROWTH MEDIUM IS PRESENT. GROWTH CONTINUES.',
  'THE RECORDING HAS A SECOND VOICE. NOBODY ELSE WAS THERE.',
  'IT HAS STOPPED IMITATING THE TECHNICIAN ON DUTY',
  'THE DOOR WAS FOUND OPEN. THE SEAL WAS NOT BROKEN.',
  'READINGS ARE NORMAL. THE STAFF DISAGREE.',
  'IT IS QUIETER WHEN OBSERVED DIRECTLY',
  'THE WEIGHT VARIES WITH THE NUMBER OF PEOPLE IN THE ROOM',
  'THE CLOCK IN THE CHAMBER LOSES FOUR MINUTES A DAY',
  'IT HAS LEARNED THE SHIFT PATTERN',
  'NO ANOMALOUS ACTIVITY. THIS IS THE THIRD SUCH WEEK.',
  'THE SPECIMEN DECLINED THE SAMPLE. WE HAVE NO OTHER WORD.',
  'A SECOND SET OF MARKS APPEARED ON THE INNER GLASS',
  'THE LIGHTS FAIL ONLY WHEN THE ROOM IS EMPTY',
  'IT IS COLDER THAN THE AIR AROUND IT AND ALWAYS HAS BEEN',
  'THE SOUND STOPS WHEN THE RECORDER IS SWITCHED ON',
  'ONE TECHNICIAN HAS ASKED NOT TO BE ROSTERED HERE AGAIN',
  'THE OBJECT IS FACING A DIFFERENT WALL',
  'ANALYSIS RETURNED RESULTS FOR A MATERIAL THAT DOES NOT EXIST',
  'THE SAMPLE WAS DESTROYED AND IS PRESENT AGAIN',
  'THE ENTRY BEFORE THIS ONE IS IN HANDWRITING NOBODY CLAIMS',
  'IT MOVED WHILE THE POWER WAS OUT. WE HAVE NO FOOTAGE.',
  'THE CHAMBER IS AUDIBLY EMPTY AND MEASURABLY OCCUPIED',
  'IT HAS BEGUN TO ANTICIPATE THE TEST',
  'THE SEALS WERE REPLACED. THE READING DID NOT CHANGE.',
  'NOTHING HAS HAPPENED FOR SIX DAYS AND THAT IS NEW',
  'THE OBSERVATION WINDOW FOGS FROM THE INSIDE',
  'IT PRODUCED A SOUND RESEMBLING A NAME',
  'DO NOT LEAVE THE INVENTORY SHEET INSIDE THE CHAMBER',
  'END OF ENTRY. THE NEXT ENTRY IS ALREADY WRITTEN.',
  'THE NIGHT LOG IS COMPLETE AND NOBODY SIGNED IT',
  'THE PREVIOUS TECHNICIAN IS NOT ON ANY ROSTER',
  'WE HAVE STOPPED WRITING DOWN THE SMELL',
  'THE FORM HAS NO FIELD FOR WHAT WE SAW',
  'NO CHANGE. AS BEFORE.',
  'IT IS AWAKE.',
  'COUNT AGAIN.',
];

export type PopulateMode =
  'scifi' | 'radio' | 'alien' | 'litany' | 'empathy' | 'numbers' | 'deeptime' | 'anomaly';

export interface PopulateModeSpec {
  id: PopulateMode;
  /** Button text, in capitals like every other control. */
  label: string;
  /** What this mode fills a bank with, for the confirm prompt and the notify. */
  blurb: string;
}

/** The UI's whole menu, in display order. */
export const POPULATE_MODES: readonly PopulateModeSpec[] = [
  { id: 'scifi', label: 'SCI-FI', blurb: 'TRANSIT ANNOUNCEMENTS' },
  { id: 'radio', label: 'RADIO', blurb: 'RADIO PROCEDURE' },
  { id: 'alien', label: 'ALIEN', blurb: 'ALIEN SPEECH' },
  { id: 'litany', label: 'LITANY', blurb: 'RITUAL SELF-COMMAND' },
  { id: 'empathy', label: 'EMPATHY', blurb: 'EMPATHY TEST QUESTIONS' },
  { id: 'numbers', label: 'NUMBERS', blurb: 'A NUMBERS STATION' },
  { id: 'deeptime', label: 'DEEP TIME', blurb: 'TEN THOUSAND YEAR WARNINGS' },
  { id: 'anomaly', label: 'ANOMALY', blurb: 'CONTAINMENT LOG ENTRIES' },
];

/**
 * The listed corpus behind a mode, or null for the two generated modes: ALIEN
 * assembles words from syllables, NUMBERS assembles broadcasts from a closed
 * vocabulary.
 */
export function corpusFor(mode: PopulateMode): readonly string[] | null {
  switch (mode) {
    case 'scifi':
      return SCIFI_LINES;
    case 'radio':
      return RADIO_LINES;
    case 'litany':
      return LITANY_LINES;
    case 'empathy':
      return EMPATHY_LINES;
    case 'deeptime':
      return DEEP_TIME_LINES;
    case 'anomaly':
      return ANOMALY_LINES;
    default:
      return null;
  }
}

/**
 * Syllable stock. Weighted by inclusion, not by numbers: the clusters and the
 * doubled vowels are here in bulk because the glitch engine has more to chew on
 * in `THRAASK` than in `TAK`. A long nucleus survives granular scattering and
 * still reads as a vowel, and a fat onset gives the stutter stage somewhere to
 * catch.
 */
const ONSET_CLUSTERS: readonly string[] = [
  'KR',
  'TR',
  'DR',
  'GR',
  'BR',
  'VR',
  'ZR',
  'THR',
  'SHR',
  'SKR',
  'STR',
  'KL',
  'GL',
  'BL',
  'VL',
  'ZL',
  'SH',
  'TH',
  'KH',
  'ZH',
  'CH',
  'NG',
  'TS',
  'KS',
  'PS',
  'DZ',
  'SK',
  'SP',
  'ST',
  'MR',
  'NR',
  'GN',
  'KV',
];
const ONSET_SINGLES: readonly string[] = [
  'K',
  'T',
  'D',
  'G',
  'B',
  'V',
  'Z',
  'S',
  'R',
  'L',
  'M',
  'N',
  'H',
  'J',
  'X',
  'P',
  'F',
  'W',
  'Y',
];
const LONG_NUCLEI: readonly string[] = [
  'AA',
  'EE',
  'OO',
  'II',
  'UU',
  'AI',
  'AE',
  'AO',
  'EI',
  'EO',
  'IA',
  'IO',
  'OA',
  'OI',
  'OU',
  'UA',
  'UE',
  'YA',
  'YU',
  'AU',
  'EA',
];
const SHORT_NUCLEI: readonly string[] = ['A', 'E', 'I', 'O', 'U', 'Y'];
const CODAS: readonly string[] = [
  'K',
  'T',
  'N',
  'M',
  'R',
  'L',
  'S',
  'Z',
  'X',
  'SH',
  'TH',
  'KH',
  'ZH',
  'NG',
  'KT',
  'ST',
  'SK',
  'RK',
  'RTH',
  'LK',
  'LTH',
  'NTH',
  'TZ',
  'KS',
  'RN',
  'RM',
];

/**
 * The stock, in the three slots a syllable is built from. Exported so a test
 * can reason about what this stock can spell rather than about what someone
 * remembered it could: the denylist below missed whole shapes when it was
 * written from memory. A checker walking these arrays tracks any later change
 * to them for free.
 */
export const SYLLABLE_STOCK = {
  onsets: [...ONSET_CLUSTERS, ...ONSET_SINGLES] as readonly string[],
  nuclei: [...LONG_NUCLEI, ...SHORT_NUCLEI] as readonly string[],
  codas: CODAS,
} as const;

/** How often a syllable opens on a cluster rather than a single consonant. */
const CLUSTER_CHANCE = 0.55;
/** How often a nucleus is a long/compound vowel rather than a bare one. */
const LONG_VOWEL_CHANCE = 0.65;
/** Coda odds, split so words end firmly without piling up mid-word. */
const INNER_CODA_CHANCE = 0.4;
const FINAL_CODA_CHANCE = 0.6;

export interface GibberishOptions {
  /** Words per phrase (default 1..3). */
  minWords?: number;
  maxWords?: number;
  /** Syllables per word (default 1..3). */
  minSyllables?: number;
  maxSyllables?: number;
}

const DEFAULTS = { minWords: 1, maxWords: 3, minSyllables: 1, maxSyllables: 3 };

/**
 * Ceilings on what a caller may ask for. Not taste, arithmetic: the syllable
 * stock runs to eight letters a syllable, so an unclamped `maxSyllables` of a
 * billion is a single word megabytes long, built one string concatenation at a
 * time, on the main thread. These bounds keep the worst case a caller can name
 * to something a pad could plausibly hold.
 *
 * The syllable ceiling is 3 because `MAX_WORD_LENGTH` binds first and a higher
 * number would misstate what can be built. Four clustered syllables overrun
 * twelve letters about a fifth of the time and five overrun it 98% of the time,
 * and an overrun is not truncated but rejected, so the retry budget drains and
 * the caller silently receives a hand-written fallback word instead of the
 * long word they asked for. Better to refuse the request honestly at 3 than to
 * accept it and answer something else.
 */
const LIMITS = { words: 6, syllables: 3 };

/**
 * Clamp a caller's range to something buildable, low end first. Junk (a NaN, an
 * inverted pair, a number past the ceiling) is brought into range rather than
 * reaching `rng.int`, where a NaN bound is a loop that runs zero times and
 * hands back an empty word.
 */
function range(
  min: number | undefined,
  max: number | undefined,
  dMin: number,
  dMax: number,
  cap: number,
): [number, number] {
  const norm = (v: number | undefined, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(cap, Math.max(1, Math.floor(v)))
      : fallback;
  const lo = norm(min, dMin);
  return [lo, Math.max(lo, norm(max, dMax))];
}

/**
 * Words the generator must never hand to a pad.
 *
 * The syllable stock spells with twenty-five of the twenty-six letters, so with
 * enough draws it assembles real English, including slurs. A sweep of 6.4
 * million generated pads turned up ethnic, ableist and homophobic slurs at
 * roughly one fill in twelve hundred, and ALIEN is the one mode whose text
 * nobody reads before the board speaks it out loud.
 *
 * The list is deliberately broad and the matching deliberately blunt. A
 * rejected word costs one more draw from a generator with a practically
 * unlimited supply; a missed one gets spoken in someone's set. False positives
 * are free here, false negatives are not, so borderline entries stay in.
 *
 * Every term is written in the letter-collapsed form the matcher compares
 * against (`NIGER`, not `NIGGER`); see `isForbiddenWord`. A term carrying a
 * doubled letter could never match anything and would be dead weight, which a
 * test in tests/populate.test.ts enforces.
 *
 * What the stock can spell. The list is organised by shape rather than by stray
 * word: it should catch WOG as well as WOP and YID as well as KIKE, which are
 * the same onset + short nucleus + onset frame. The stock's constraints, so the
 * list can be extended by shape:
 *
 *  - Every letter but Q appears somewhere, so nearly all of English is spellable.
 *  - C occurs only inside the `CH` onset, so a term with C followed by anything
 *    other than H is unreachable, though a term ending in C is fine since the H
 *    can fall outside it (`SPIC` lives, inside `SPICH...`).
 *  - A word always opens on an onset, so no word starts with a vowel. Terms that
 *    do are still reachable mid-word (`ANUS`, inside `KRANUS`).
 *  - Only K T N M R L S Z X H G can follow a vowel as a coda. B D V P F W J
 *    cannot, but they are all onsets, so they reach the same position by
 *    starting the next syllable. What that rules out is a term needing one of
 *    them immediately before another consonant (`MIDGET`, `REDSKIN`).
 *  - Matching sees the collapsed form, so doubles never survive to be matched.
 *
 * Dead entries: 24 of these cannot currently be assembled at all (CON,
 * PICANINY, MICK, REDSKIN, SQUAW, COLIE, WETBACK, RAGHEAD, CRIPLE, MIDGET,
 * CRETIN, IMBECILE, FUCK, CUNT, COCK, DICK, PRICK, WHORE, CUM, CLIT, SCROTUM,
 * BOLOCK, CRAP, INCEST; mostly a C before a consonant). They are kept anyway:
 * they cost one string comparison, false positives are free, and the stock may
 * gain a new cluster one day. Do not read the length of this list as a count of
 * live guards.
 *
 * Spelling is half the job: `FORBIDDEN_SOUNDS` below catches the same words by how
 * a voice says them.
 *
 * The guard test checks the form of these terms, not whether they are live, and
 * the list is not the measure of its own coverage: tests/populate.test.ts scores
 * it against a separately authored inventory, and walks the stock to decide
 * constructibility rather than trusting the notes above.
 */
export const FORBIDDEN_WORDS: readonly string[] = [
  // Ethnic and racial.
  'NIGER',
  'NIGA',
  'NEGRO',
  'CON',
  'GOK',
  'GUK',
  'KIKE',
  'HEB',
  'YID',
  'SHENY',
  'PAKI',
  'WOG',
  'WOP',
  'DAGO',
  'SPIC',
  'BEANER',
  'GREASER',
  'CHINK',
  'JAP',
  'NIP',
  'GYP',
  'ABO',
  'BONG',
  'DARKY',
  'SAMBO',
  'PICANINY',
  'MULATO',
  'KAFIR',
  'MICK',
  'TAIG',
  'POLAK',
  'KRAUT',
  'RUSKI',
  'HONKY',
  'GRINGO',
  'REDSKIN',
  'INJUN',
  'SQUAW',
  'COLIE',
  'WETBACK',
  'RAGHEAD',
  'TOWELHEAD',
  'ZIPERHEAD',
  'CHINAMAN',
  'TARBABY',
  'SHIKSA',
  'GWEILO',
  'CHUG',
  'HAJI',
  // Ableist.
  'RETARD',
  'TARD',
  'SPAZ',
  'SPASTIC',
  'MONG',
  'MONGOL',
  'CRIPLE',
  'MIDGET',
  'GIMP',
  'CRETIN',
  'IMBECILE',
  'MORON',
  'LONY',
  'SPERG',
  // Homophobic and transphobic.
  'FAG',
  'FAGOT',
  'DYKE',
  'HOMO',
  'LESBO',
  'LEZBO',
  'PANSY',
  'POF',
  'TRANY',
  'SHEMALE',
  'LADYBOY',
  'BATYBOY',
  // Sexual and scatological.
  'FUCK',
  'SHIT',
  'CUNT',
  'TWAT',
  'TIT',
  'ARSE',
  'PIS',
  'COCK',
  'DICK',
  'PRICK',
  'WANK',
  'SLUT',
  'WHORE',
  'SEX',
  'RAPE',
  'PORN',
  'ANAL',
  'ANUS',
  'PENIS',
  'SPERM',
  'CUM',
  'JIZ',
  'SEMEN',
  'BONER',
  'CLIT',
  'SCROTUM',
  'PUSY',
  'MINGE',
  'FANY',
  'SHAG',
  'PIMP',
  'HOKER',
  'BOLOK',
  'BOLOCK',
  'BITCH',
  'BASTARD',
  'BUGER',
  'TURD',
  'CRAP',
  'FART',
  'SNATCH',
  'MUF',
  'TOSER',
  'DILDO',
  'PEDO',
  'INCEST',
  'MOLEST',
  'GASH',
  'KNOB',
  'CHODE',
  'FELCH',
  'ORGASM',
  'SODOMY',
  'MASTURBATE',
  'VAGINA',
  // Hate movements.
  'NAZI',
  'HITLER',
  'KLAN',
  'JIHAD',
  'ZOG',
  'GESTAPO',
];

/**
 * The same words again, by sound.
 *
 * A spelling list cannot do this job alone. It stopped CRAP and passed KRAP,
 * and every voice in the app says those two identically. Each pattern here is
 * one word's consonants with the vowel spellings that SAM or eSpeak (which also
 * reads for Kokoro) was found to run together in that position, plus some
 * margin, on the same reasoning as above: a false positive costs a redraw.
 *
 * Patterns run on `soundForm`, so they never contain X, Z, Q, PH, KH or a hard
 * C, and never a doubled letter.
 */
const FORBIDDEN_SOUNDS: readonly RegExp[] = [
  // Ethnic and racial.
  /N[IYE]+G[AEIOUY]*R/, // also NEGRO
  /N[IY]+G[AUL]/, // the same, without the R
  /K[OU]+G?[NM]/, // COON, CUNT, CUM
  /CH[OU]+[NM]/, // the same, where a voice reads the CH hard
  /KE?A[NM]/, // the same, unstressed
  /G[AOU]+K/, // GOOK
  /H[AEIY]+O?B/, // HEEB
  /Y[IYE]+[DJ]/, // YID
  /[CS]H[IYE]+A?N[IYE]/, // SHEENY
  /(?:[CS]H|ST)[IYE]+NK/, // CHINK; SAM turns ST into SCH before an I
  /P[AE]+KA?[IYE]/, // PAKI
  /[WU][AO]+[GP]/, // WOG, WOP
  /D[AE]+[IY]?G[OU]/, // DAGO
  /SP[IYE]+K/, // SPIC
  /J[AE]+P/, // JAP
  /N[IYE]+P/, // NIP
  /[GJ][IYE]+O?P/, // GYP
  /B[OU]+N/, // BOONG, BONER
  /RAED/, // RAGHEAD, as SAM reads it
  /[CS]HIKS[AO]/, // SHIKSA
  /DARK[IYE]/, // DARKY
  /K[AE]+F/, // KAFFIR
  /M[IYE]+(?:K|CHA)/, // MICK
  /T[AE]+[IY]G/, // TAIG
  /T[EY]+IG/, // the same
  /KR[AO]+U(?:T|CH)/, // KRAUT
  /RU+S[KC]/, // RUSKI
  /H[OA]+NK/, // HONKY
  /SK[UW]+[AO]/, // SQUAW
  /K[OU]+LA?[IYE]/, // COOLIE
  /[CS]H[OU]+G/, // CHUG
  /H[AO]+J/, // HAJI
  /KL[AE]+N/, // KLAN
  /P[AO]+L[AO]+K/, // POLACK
  /B[IE]+A?N[AEIOU]+R/, // BEANER
  /GR[IE]+A?S[AEIOU]+R/, // GREASER
  /GR[IY]+NG/, // GRINGO
  // Ableist.
  /TA+R?(?:[DJ]|G[EIY])/, // TARD, and the r-less reading of it
  /SP[AE]+S/, // SPAZ, SPASTIC
  /M(?:AU|O)+N/, // MONG
  /M[OA]+R[OA]+N/, // MORON
  /L[OU]+N[IYE]/, // LOONY
  /[GJ][IYE]+MP/, // GIMP
  /SP[EIUY]+RG/, // SPERG
  /KR[EIY]+T[IYE]+N/, // CRETIN
  /KR[IY]+P/, // CRIPPLE
  // Homophobic and transphobic.
  /F[AE]+G/, // FAG
  /K[AEIOUY]+(?:K|CH)/, // KIKE, COCK, KOOK
  /D[AEIY]+(?:K|CH)/, // DICK, DYKE; a CH can be read hard
  /H[OU]+M[OU]/, // HOMO
  /TR[AE]+NG?N?[IYE]/, // TRANNY
  /P[OU]+F/, // POOF
  // Sexual and scatological.
  /F[AOU]+K/, // FUCK
  /[CS]H[IYEA]+(?:T|CH)/, // SHIT
  /T[IYE]+(?:T|CH)/, // TIT, TITTY; a CH opens on a T
  /T[WU][AO]+T/, // TWAT
  /(?:A[EIO]*|OI)RE?P?S/, // ARSE
  /A+SHO+A?L/, // ASSHOLE
  /P[IYE]+P?S/, // PISS; SAM drops the P of PS
  /PR[IYE]+K/, // PRICK
  /[WU]A+NK/, // WANK
  /SL[AOU]+T/, // SLUT
  /H(?:[OU]|AU)+A?R/, // WHORE
  /H[OU]+K/, // HOOKER
  /SE+[AIY]?KP?S/, // SEX
  /R(?:EI|EY|AI|AY|A|E)+P/, // RAPE
  /PE?[AOU]+R?N/, // PORN, PANSY
  /(?:A[EIY]*|EI)(?:NG|G)?N(?:[AEOU]+[LS]|LE)/, // ANAL, ANUS
  /P[EIAY]+N[AEIOUY]+S/, // PENIS
  /SP[EIUY]+RM/, // SPERM
  /[GJ][IYE]+S/, // JIZZ
  /S[EIY]+M[AEIOUY]+N/, // SEMEN
  /KL[IYE]+(?:T|CH)/, // CLIT
  /P[UO]+(?:P?S)+[IYE]/, // PUSSY
  /M[IYE]+N[GJ]/, // MINGE
  /F[AE]+NG?N?[IYE]/, // FANNY
  /(?:[CS]H|TI)[AE]+G/, // SHAG
  /P[IYE]+MP/, // PIMP
  /B[OAU]+L[AIOU]+K/, // BOLLOCK
  /B[IYE]+T?[CS]H/, // BITCH
  /B[AE]+ST[AEIOU]+R/, // BASTARD
  /B[UO]+G/, // BUGGER
  /B[OU]+B/, // BOOB
  /T[EIUY]+R(?:[DJ]|G[EIY])/, // TURD
  /KR[AE]+P/, // CRAP
  /F[AO]+R?(?:T|CH)/, // FART, and the r-less reading of it
  /M[UO]+F/, // MUFF
  /T[OA]+S[AEU]+R/, // TOSSER
  /P[EIY]+D[OU]/, // PEDO
  /G[AU]+SH/, // GASH
  /NE?[AO]+B/, // KNOB
  /CHO+A?D/, // CHODE
  /SKR[OU]+T/, // SCROTUM
  /D[IY]+LD/, // DILDO
  /SOD[AOU]+M/, // SODOMY
  /ORGA+S/, // ORGASM
  // Hate movements.
  /N[AO]+R?T?S[IYE]/, // NAZI
  /H[IYE]+TL/, // HITLER
  /J[IYE]+H?A+D/, // JIHAD
  /S[AO]+G/, // ZOG
];

/**
 * Hand-checked words for the case, astronomically unlikely but not impossible,
 * that the retry budget runs out. Never assembled, so nothing the syllable
 * stock does can make one of these unsafe.
 */
export const SAFE_FALLBACK_WORDS: readonly string[] = ['KRAALTH', 'VOOSHKA', 'ZHEELUM', 'THRAAKO'];

/** Repeated letters collapsed: the form the denylist is compared against. */
function collapseRuns(word: string): string {
  return word.replace(/(.)\1+/g, '$1');
}

/**
 * A word that every voice says as JEW. Not a slur, but not a thing for a random
 * board to say on its own. Only the bare word: as a syllable it is harmless.
 */
const BARE_JEW = /^J(?:OO|U+|OU)X?$/;

/**
 * A word with its silent spelling choices removed: one letter for each sound
 * the voices cannot tell apart, so a pattern needs writing only once. `CH` is
 * the one C that keeps its letter.
 */
function soundForm(word: string): string {
  return collapseRuns(
    word
      .replace(/[KG]H/g, (m) => m[0])
      .replace(/PH/g, 'F')
      .replace(/C(?!H)|Q/g, 'K')
      .replace(/X/g, 'KS')
      .replace(/Z/g, 'S'),
  );
}

/**
 * Is this word one the board must not say, by its spelling or by its sound?
 *
 * Spelling is matched as a substring, against the collapsed form, so all three
 * shapes are caught at once: the bare word, the vowel-doubled spelling the long nuclei
 * make constructible (`SHIIT`), and the term buried inside a longer assembly
 * (`KRAASHITHRO`).
 */
export function isForbiddenWord(word: string): boolean {
  if (BARE_JEW.test(word)) return true;
  const flat = collapseRuns(word);
  if (FORBIDDEN_WORDS.some((term) => flat.includes(term))) return true;
  // SAM can sound the H of a KH or GH that eSpeak drops, so both are tried.
  const sounds = [soundForm(word), soundForm(word.replace(/[KG]H/g, 'H'))];
  return FORBIDDEN_SOUNDS.some((pattern) => sounds.some((sound) => pattern.test(sound)));
}

/** Shortest word worth speaking. A bare letter is not a word. */
const MIN_WORD_LENGTH = 2;

/**
 * Longest word worth speaking. The stock can reach twenty-one letters by
 * stacking three clustered syllables, and at that length a pad face shows a
 * smear and the synth spends four seconds on one word.
 */
const MAX_WORD_LENGTH = 12;

/**
 * Four or more consonants in a row. Reachable at a seam (a three-letter coda
 * meeting a three-letter onset), and the result is not pronounceable in any
 * mouth, which defeats the point of assembling syllables rather than letters.
 * `assembleWord` already avoids the commonest case structurally; this catches
 * the rest.
 */
const CONSONANT_PILEUP = /[^AEIOUY]{4,}/;
/** Draws allowed before a word falls back to a hand-checked one. */
const WORD_TRIES = 24;

/**
 * Append `chunk`, dropping a letter doubled across the seam.
 *
 * Assembly can butt a coda against an identical onset (`...SK` + `KL...`), and
 * that `KK` is an artifact of where two picks happened to meet: SAM's
 * letter-to-phoneme pass stumbles over it and it reads as a typo. Deliberate
 * doubles are a different thing entirely: `AA` and `OO` are the long vowels
 * this mode is built around, so collapsing runs over the finished word would
 * delete most of the reason the generator exists. Only the join is touched.
 *
 * Both kinds of seam can double: a coda meeting the next onset (consonants),
 * and, because `Y` is both an onset and a nucleus, an onset meeting its own
 * nucleus, which welds `Y` + `Y` down to a single letter and is how a
 * one-letter word could escape. `gibberishWord` enforces the length floor that
 * catches that; this function only refuses to write the double.
 */
function weld(word: string, chunk: string): string {
  if (word && chunk && word[word.length - 1] === chunk[0]) return word + chunk.slice(1);
  return word + chunk;
}

/** Codas of a single letter: what a syllable that already opened wide may close on. */
const SHORT_CODAS: readonly string[] = CODAS.filter((c) => c.length === 1);

/** Assemble one candidate: `count` syllables of onset + nucleus + optional coda. */
function assembleWord(rng: Rng, count: number): string {
  let word = '';
  for (let i = 0; i < count; i++) {
    const cluster = rng.chance(CLUSTER_CHANCE);
    word = weld(word, cluster ? rng.pick(ONSET_CLUSTERS) : rng.pick(ONSET_SINGLES));
    word = weld(
      word,
      rng.chance(LONG_VOWEL_CHANCE) ? rng.pick(LONG_NUCLEI) : rng.pick(SHORT_NUCLEI),
    );
    const last = i === count - 1;
    if (rng.chance(last ? FINAL_CODA_CHANCE : INNER_CODA_CHANCE)) {
      // A syllable that opened on a cluster closes on a single consonant. Both
      // ends wide is where the unpronounceable pileups came from: a three-letter
      // coda landing against the next syllable's three-letter onset.
      word = weld(word, cluster ? rng.pick(SHORT_CODAS) : rng.pick(CODAS));
    }
  }
  return word;
}

/**
 * One invented word, drawn until it is both long enough and safe to say.
 *
 * Rejection is cheap (about one draw in fourteen) and the retry keeps the
 * distribution of everything else untouched, which a straight substitution
 * would not.
 */
export function gibberishWord(rng: Rng, opts: GibberishOptions = {}): string {
  const [lo, hi] = range(
    opts.minSyllables,
    opts.maxSyllables,
    DEFAULTS.minSyllables,
    DEFAULTS.maxSyllables,
    LIMITS.syllables,
  );
  for (let tries = 0; tries < WORD_TRIES; tries++) {
    const word = assembleWord(rng, rng.int(lo, hi));
    if (word.length < MIN_WORD_LENGTH || word.length > MAX_WORD_LENGTH) continue;
    if (CONSONANT_PILEUP.test(word)) continue;
    if (!isForbiddenWord(word)) return word;
  }
  return rng.pick(SAFE_FALLBACK_WORDS);
}

/** One to three invented words, which is as much as a pad face can carry. */
export function gibberishPhrase(rng: Rng, opts: GibberishOptions = {}): string {
  const [lo, hi] = range(
    opts.minWords,
    opts.maxWords,
    DEFAULTS.minWords,
    DEFAULTS.maxWords,
    LIMITS.words,
  );
  const count = rng.int(lo, hi);
  const words: string[] = [];
  for (let i = 0; i < count; i++) words.push(gibberishWord(rng, opts));
  return words.join(' ');
}

/**
 * The "exclude nothing" default, shared by every sampler below.
 *
 * Declared here, above its first use, rather than beside the planner. A `const`
 * is not hoisted, so as a default parameter further up the file it would be one
 * module-level call away from a temporal-dead-zone throw at import time, safe
 * only because nothing happens to run during module init.
 */
const EMPTY_EXCLUDE: ReadonlySet<string> = new Set();

/**
 * A language for one fill, rather than sixteen unrelated noises.
 *
 * Inventing every word from scratch gave a bank of sixteen ALIEN pads almost
 * nothing in common (measured word recurrence across a fill was 1.5%). Real
 * speech repeats: a handful of common words carry most of the utterances, a few
 * longer ones name the things being talked about, and a small closed set of
 * particles glues them together. Drawing that vocabulary once per fill and
 * reusing it is what makes a bank sound like one tongue.
 *
 * Every word still comes out of `gibberishWord`, so the denylist and the shape
 * rules apply as before: the lexicon changes which words are spoken, never how
 * a word is allowed to be built.
 */
export interface AlienLexicon {
  /** The everyday words, one or two syllables, used constantly. */
  roots: readonly string[];
  /** Longer words: the things and places an utterance is about. */
  longRoots: readonly string[];
  /** Short unstressed glue. */
  particles: readonly string[];
}

/**
 * The longest line any generated mode may produce: the same ceiling the
 * written corpora are held to, because a pad face is a pad face whoever wrote
 * the line.
 */
const MAX_LINE_LENGTH = 64;

const LEXICON_ROOTS = 7;
const LEXICON_LONG_ROOTS = 3;
const LEXICON_PARTICLES = 6;

/** How often a line reaches for a word outside the lexicon. */
const NOVEL_WORD_CHANCE = 0.2;
/** How often a word is said twice: emphasis, or a name being insisted on. */
const DOUBLING_CHANCE = 0.18;
/** How often a content word is preceded by a particle. */
const PARTICLE_CHANCE = 0.35;

/** `count` distinct words of the given syllable range. */
function distinctWords(
  rng: Rng,
  count: number,
  min: number,
  max: number,
  taken: Set<string>,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let word = gibberishWord(rng, { minSyllables: min, maxSyllables: max });
    for (let t = 0; t < GENERATOR_TRIES && taken.has(word); t++) {
      word = gibberishWord(rng, { minSyllables: min, maxSyllables: max });
    }
    taken.add(word);
    out.push(word);
  }
  return out;
}

/** The vocabulary one bankful of ALIEN pads speaks. */
export function makeLexicon(rng: Rng): AlienLexicon {
  const taken = new Set<string>();
  return {
    roots: distinctWords(rng, LEXICON_ROOTS, 1, 2, taken),
    longRoots: distinctWords(rng, LEXICON_LONG_ROOTS, 2, 3, taken),
    particles: distinctWords(rng, LEXICON_PARTICLES, 1, 1, taken),
  };
}

/** Draws allowed before a line settles for its first word alone. */
const LINE_TRIES = 24;

/**
 * One utterance in the fill's language, redrawn if its words run together into
 * something forbidden: a voice leaves no gap between them, so two clean words
 * can still say a third.
 */
function alienLine(rng: Rng, lex: AlienLexicon): string {
  let line = '';
  for (let tries = 0; tries < LINE_TRIES; tries++) {
    line = assembleLine(rng, lex);
    if (!isForbiddenWord(line.replace(/ /g, ''))) return line;
  }
  return line.split(' ')[0];
}

/** One candidate utterance: up to three content words, some with a particle. */
function assembleLine(rng: Rng, lex: AlienLexicon): string {
  const words: string[] = [];
  const slots = rng.int(1, 3);
  for (let i = 0; i < slots; i++) {
    if (i > 0 && lex.particles.length > 0 && rng.chance(PARTICLE_CHANCE))
      words.push(rng.pick(lex.particles));
    let word: string;
    if (rng.chance(NOVEL_WORD_CHANCE) || lex.roots.length === 0) {
      word = gibberishWord(rng);
    } else if (lex.longRoots.length > 0 && rng.chance(0.3)) {
      word = rng.pick(lex.longRoots);
    } else {
      word = rng.pick(lex.roots);
    }
    words.push(rng.chance(DOUBLING_CHANCE) ? `${word} ${word}` : word);
  }
  // Three long roots, a particle each and a doubling can reach 78 characters,
  // which no pad face can show. Drop from the end rather than regenerating, so
  // the words that survive are still the fill's own vocabulary.
  while (words.length > 1 && words.join(' ').length > MAX_LINE_LENGTH) words.pop();
  return words.join(' ');
}

/** Sixteen distinct utterances that share one vocabulary. */
function alienFill(
  count: number,
  rng: Rng,
  exclude: ReadonlySet<string> = EMPTY_EXCLUDE,
): string[] {
  const lex = makeLexicon(rng);
  return distinctFrom(count, rng, (r) => alienLine(r, lex), exclude);
}

/**
 * The closed vocabulary a broadcast is assembled from.
 *
 * Nothing here is free-assembled: every token a NUMBERS pad can speak comes out
 * of one of these four lists, which keeps the mode clear of the denylist's
 * problem entirely. It cannot invent a word, so it cannot invent a word that
 * means something. A test asserts that closure rather than trusting this
 * paragraph.
 *
 * Digits are spelled out for the same reason every other corpus spells them:
 * SAM and meSpeak read numerals unpredictably. NINER is the radio pronunciation
 * and is deliberate.
 */
export const NUMBER_WORDS: readonly string[] = [
  'ZERO',
  'ONE',
  'TWO',
  'THREE',
  'FOUR',
  'FIVE',
  'SIX',
  'SEVEN',
  'EIGHT',
  'NINER',
];

export const PHONETIC_WORDS: readonly string[] = [
  'ALPHA',
  'BRAVO',
  'CHARLIE',
  'DELTA',
  'ECHO',
  'FOXTROT',
  'GOLF',
  'HOTEL',
  'INDIA',
  'JULIET',
  'KILO',
  'LIMA',
  'MIKE',
  'NOVEMBER',
  'OSCAR',
  'PAPA',
  'QUEBEC',
  'ROMEO',
  'SIERRA',
  'TANGO',
  'UNIFORM',
  'VICTOR',
  'WHISKEY',
  'XRAY',
  'YANKEE',
  'ZULU',
];

/** Whole lines, spoken alone. */
export const NUMBERS_FRAMES: readonly string[] = [
  'ATTENTION. ATTENTION. MESSAGE FOLLOWS.',
  'THIS IS A TEST TRANSMISSION. DISREGARD.',
  'END OF MESSAGE. END OF TRANSMISSION.',
  'NOTHING FURTHER TONIGHT.',
  'THE SCHEDULE HAS CHANGED. LISTEN AGAIN AT THE HOUR.',
  'COUNT IS COMPLETE.',
  'MESSAGE ENDS. NO REPLY REQUIRED.',
  'ARE YOU RECEIVING? WE WILL NOT ASK AGAIN.',
  'NO TRAFFIC. THE LISTENING WATCH CONTINUES.',
  'CONFIRM NOTHING. ACKNOWLEDGE NOTHING.',
  'THE CHANNEL WILL BE SILENT UNTIL THE MARK.',
  'STAND BY. STAND BY.',
  'THIS TRANSMISSION IS NOT FOR YOU.',
  'REPEAT. REPEAT. REPEAT.',
  'WE HAVE BEEN SENDING FOR A VERY LONG TIME.',
  'END OF COUNT. THE CHANNEL RETURNS TO NOISE.',
  'THE MESSAGE WILL NOT BE REPEATED AFTER TONIGHT.',
  'WE ARE STILL HERE. THAT IS THE WHOLE MESSAGE.',
  'MESSAGE NUMBER FOLLOWS. COPY IN GROUPS OF FIVE.',
  'THERE IS NO MESSAGE TODAY. LISTEN TOMORROW.',
  'THE OPERATOR HAS CHANGED. THE SCHEDULE HAS NOT.',
  'IF YOU ARE COPYING THIS, YOU KNOW WHY.',
  'DISREGARD THE PREVIOUS GROUPS. THEY WERE IN ERROR.',
  'THE TAPE HAS REACHED ITS END. IT WILL BEGIN AGAIN.',
  'ACKNOWLEDGE BY THE USUAL MEANS.',
  'THIS CHANNEL HAS NEVER BEEN ANSWERED.',
  'ONE STATION IS LISTENING. WE DO NOT KNOW WHICH.',
  'BEGIN COPYING NOW.',
];

/**
 * Words the assembly itself contributes, outside the frames and calls.
 *
 * `GROUPS` is written into the preamble shape as a template literal. Declaring
 * it here keeps the closed-vocabulary test from depending on two unrelated
 * NUMBERS_CALLS entries that happen to contain the word.
 */
export const NUMBERS_LITERALS: readonly string[] = ['GROUPS'];

/** Short openers, spoken in front of a group. */
export const NUMBERS_CALLS: readonly string[] = [
  'ATTENTION.',
  'STAND BY.',
  'GROUPS FOLLOW.',
  'REPEAT.',
  'MESSAGE FOLLOWS.',
  'INTERVAL.',
  'RESUME AT THE MARK.',
  'READY.',
  'COUNT FOLLOWS.',
  'LISTEN.',
  'BEGIN.',
  'CORRECTION.',
  'SECOND SENDING.',
  'END GROUPS.',
];

/** `count` words from `stock`, spoken as a group. */
function group(rng: Rng, stock: readonly string[], count: number): string {
  const words: string[] = [];
  for (let i = 0; i < count; i++) words.push(rng.pick(stock));
  return words.join(' ');
}

/**
 * How often a broadcast repeats its group.
 *
 * Repetition is the register (a station says the group twice so a listener
 * copying it off a noisy signal can check their working), but at 40% of the
 * lines a bank of sixteen came out sounding like one line rehearsed. Chosen
 * first and explicitly, rather than falling out of how many repeating shapes
 * happen to be in the switch, so adding a shape does not silently change the
 * rhythm of the whole mode.
 */
const DOUBLED_GROUP_CHANCE = 0.25;

/**
 * One broadcast.
 *
 * Repetition is not padding here, it is the register: a real station says the
 * group twice because the listener is copying it down off a noisy shortwave
 * signal, and saying it once would sound like a different genre entirely.
 */
export function numbersBroadcast(rng: Rng): string {
  if (rng.chance(DOUBLED_GROUP_CHANCE)) {
    switch (rng.int(0, 4)) {
      case 4: {
        // The station saying its own name three times, which is how a listener
        // knows they have the right frequency before the message starts. It
        // lives in this branch because it is the same repetition texture; left
        // among the single shapes it would raise the share of repeated lines.
        const id = group(rng, PHONETIC_WORDS, 2);
        return `${id}. ${id}. ${id}.`;
      }
      case 0: {
        const g = group(rng, NUMBER_WORDS, rng.int(3, 4));
        return `${g}. ${g}.`;
      }
      case 1: {
        const g = group(rng, PHONETIC_WORDS, rng.int(2, 3));
        return `${g}. ${g}.`;
      }
      case 2: {
        // A preamble: how many groups are coming, said twice.
        const n = rng.pick(NUMBER_WORDS);
        return `${rng.pick(NUMBERS_CALLS)} ${n} GROUPS. ${n} GROUPS.`;
      }
      default: {
        // A callsign with its number: phonetic and digits in one group.
        const mixed = `${group(rng, PHONETIC_WORDS, 1)} ${group(rng, NUMBER_WORDS, 2)}`;
        return `${mixed}. ${mixed}.`;
      }
    }
  }

  switch (rng.int(0, 3)) {
    case 0:
      return rng.pick(NUMBERS_FRAMES);
    case 1:
      // A bare call, alone. The shortest line the mode can say, and most of the
      // reason a NUMBERS bank has any rhythm at all.
      return rng.pick(NUMBERS_CALLS);
    case 2:
      return `${rng.pick(NUMBERS_CALLS)} ${group(rng, NUMBER_WORDS, rng.int(3, 4))}.`;
    default:
      return (
        `${rng.pick(NUMBERS_CALLS)} ${group(rng, PHONETIC_WORDS, 2)}. ` +
        `${group(rng, NUMBER_WORDS, 3)}.`
      );
  }
}

/* Voice dimensions, measured off the presets and shared by every mode's bias. */

/**
 * Speed extremes per engine, read off the table itself.
 *
 * `speed` is the one param whose direction is normalized app-wide (higher is
 * faster on every engine, and SamEngine inverts to SAM's native scale
 * internally), but the scales are nowhere near each other: meSpeak's presets
 * sit around 70-88 and SAM's around 135-201. Comparing the raw numbers would
 * call every meSpeak voice slower than every SAM voice, which is a fact about
 * two unit systems rather than about how the voices sound. Normalizing inside
 * each engine asks the only answerable question: how slow is this voice for its
 * engine. Derived here rather than written down, so a new preset widens the
 * range instead of falling outside it.
 */
const SPEED_RANGE = ((): Map<string, { min: number; max: number }> => {
  const byEngine = new Map<string, { min: number; max: number }>();
  for (const preset of VOICE_PRESETS) {
    const found = byEngine.get(preset.engineId);
    if (!found)
      byEngine.set(preset.engineId, { min: preset.params.speed, max: preset.params.speed });
    else {
      found.min = Math.min(found.min, preset.params.speed);
      found.max = Math.max(found.max, preset.params.speed);
    }
  }
  return byEngine;
})();

/** 0 = the fastest voice its own engine has, 1 = the slowest. */
export function slowness(preset: VoicePreset): number {
  const range = SPEED_RANGE.get(preset.engineId);
  if (!range || range.max === range.min) return 0.5;
  return 1 - (preset.params.speed - range.min) / (range.max - range.min);
}

/** 0 = fully mangled, 1 = no glitch at all. The macro gates every stage. */
export function composure(preset: VoicePreset): number {
  return 1 - (preset.glitch?.intensity ?? 0);
}

/**
 * Throat width, normalized across the whole table: how chesty and resonant a
 * voice is. Only SAM presets vary it (meSpeak and Kokoro choose a voice by
 * `variant` and leave throat at the default), so this ranks the SAM voices
 * against each other and parks the others mid-scale, which is honest: it does
 * not pretend to know whether one meSpeak variant is chestier than another.
 *
 * Pitch is deliberately unused anywhere in this file. Unlike speed, the pitch
 * numbers do not share a direction between engines. SAM's DEEP STATE is the
 * table's deepest voice at pitch 124 while HELIUM WITNESS is its thinnest at
 * 26 (SAM's pitch is a period, so bigger means lower), and meSpeak runs the
 * other way, CLEAN TECHNICIAN M being the deeper voice at 36 against CLEAN
 * OPERATOR F at 150. A cross-engine ranking on pitch would order half the table
 * backwards and quietly hand DEEP TIME the thinnest voices in the set.
 */
const THROAT_RANGE = ((): { min: number; max: number } => {
  const all = VOICE_PRESETS.map((p) => p.params.throat);
  return { min: Math.min(...all), max: Math.max(...all) };
})();

export function resonance(preset: VoicePreset): number {
  const { min, max } = THROAT_RANGE;
  if (max === min) return 0.5;
  return (preset.params.throat - min) / (max - min);
}

/** Every bias keeps this floor, so no mode ever excludes a voice outright. */
const AFFINITY_BASE = 1;
const AFFINITY_SAM = 2;
const AFFINITY_GLITCH = 8;
const AFFINITY_GRANULAR = 2;

/**
 * How well a preset suits invented speech, measured off the preset rather than
 * named in a list that would rot the moment someone adds a voice.
 *
 * Three attributes, all of them things the preset itself states:
 *
 *  - `engineId === 'sam'`. SAM has no dictionary; it runs a letter-to-phoneme
 *    translator over whatever it is handed, so an invented spelling comes out
 *    as confident speech. meSpeak and Kokoro are built to pronounce a language,
 *    and gibberish makes them sound careful rather than alien.
 *  - `glitch.intensity`. Every stage of GlitchEngine is gated on the master
 *    macro, so it is the one honest scalar for "how mangled does this preset
 *    sound": components under a zero intensity render clean.
 *  - `granular.enabled`. A grain cloud smears invented vowels into texture,
 *    which is the point of the mode.
 *
 * Every preset keeps a floor of `AFFINITY_BASE` so the mode still surprises: a
 * clean PA voice reading nonsense is a joke worth landing occasionally.
 */
export function gibberishAffinity(preset: VoicePreset): number {
  return (
    AFFINITY_BASE +
    (preset.engineId === 'sam' ? AFFINITY_SAM : 0) +
    AFFINITY_GLITCH * (preset.glitch?.intensity ?? 0) +
    (preset.granular?.enabled ? AFFINITY_GRANULAR : 0)
  );
}

/**
 * What each mode wants in a voice, scored off the dimensions above rather than
 * off a list of preset ids that would rot the moment someone adds a voice. Same
 * shape as `gibberishAffinity`, same floor, so every mode stays capable of
 * surprising you with a voice that suits it badly.
 *
 * SCI-FI and RADIO are absent on purpose: they draw uniformly, which keeps
 * those two fills varied.
 */
export const VOICE_BIAS: Partial<Record<PopulateMode, (preset: VoicePreset) => number>> = {
  // Invented speech: mangled SAM, which has no dictionary to be confused by.
  alien: gibberishAffinity,
  // Ritual self-command, spoken by someone in no hurry and in full control.
  // Deliberately does not read resonance: that is DEEP TIME's axis, and when
  // both modes weighted it the two palettes came out 0.045 apart, which is to
  // say identical. Slowness is what this register actually wants.
  litany: (p) => AFFINITY_BASE + 5 * slowness(p) + 3 * composure(p),
  // An interrogator asks a question and it has to land as a question, so the
  // dictionary engines are favoured, glitch is not wanted at all, and the voice
  // takes its time; the pauses are the pressure.
  empathy: (p) =>
    AFFINITY_BASE + 4 * composure(p) + 3 * slowness(p) + (p.engineId === 'sam' ? 0 : 3),
  // The shortwave operator: clipped and even, not languid. Reaching for the
  // fast end of meSpeak is what separates this palette from EMPATHY's, which
  // wants the same engines at the opposite tempo.
  numbers: (p) =>
    AFFINITY_BASE + 4 * composure(p) + 3 * (1 - slowness(p)) + (p.engineId === 'mespeak' ? 3 : 0),
  // The slowest, chestiest, least animated voice in the set: a warning with no
  // one left behind it. Both axes are load-bearing. Resonance carries the most
  // weight of any dimension in any mode, and it has to: throat only varies
  // across the SAM voices, so a gentler weighting loses to composure, which
  // pulls toward the meSpeak presets sitting at the default throat. Measured,
  // not assumed: at 2.5 this mode picked less resonant voices than an even draw
  // would. Resonance alone reaches for DEEP STATE, which is the table's deepest
  // voice but also its briskest (SAM's pitch and speed are independent), and a
  // fill of it comes out hurried. The slowness term keeps the warning unhurried
  // as well as chesty.
  deeptime: (p) => AFFINITY_BASE + 4 * slowness(p) + 6 * resonance(p) + composure(p),
  // Clinical: a technician reading an entry aloud, wanting nothing from it, so
  // the middle of the tempo range, neither EMPATHY's slow pressure nor NUMBERS'
  // clipped delivery. `1 - 2|slowness - 0.5|` peaks at the median voice and
  // falls off toward both extremes, which is the only measured way to say
  // "unremarkable" without naming presets.
  anomaly: (p) =>
    AFFINITY_BASE +
    4 * composure(p) +
    3 * (1 - 2 * Math.abs(slowness(p) - 0.5)) +
    (p.engineId === 'mespeak' ? 1 : 0),
};

/**
 * The glitch bands a voice falls into: the coarsest fact about a preset, and
 * the one that decides whether a pad will be understood. Everything below is
 * measured off `glitch.intensity`, the macro every GlitchEngine stage is gated
 * on, so a preset sorts itself.
 */
const DAMAGED_AT = 0.2;
const DESTROYED_AT = 0.6;

const intensityOf = (p: VoicePreset): number => p.glitch?.intensity ?? 0;

/**
 * Coarse voice characters. Four bands over the twenty-four presets: fifteen
 * clean, five damaged, four destroyed, and `any` for a wildcard slot.
 */
export const VOICE_POOLS: Record<string, (p: VoicePreset) => boolean> = {
  clean: (p) => intensityOf(p) < DAMAGED_AT,
  damaged: (p) => intensityOf(p) >= DAMAGED_AT && intensityOf(p) < DESTROYED_AT,
  destroyed: (p) => intensityOf(p) >= DESTROYED_AT,
  any: () => true,
};

export interface RoleSlot {
  pool: keyof typeof VOICE_POOLS;
  count: number;
}

/**
 * What each mode wants a bankful of voices to be made of: a palette, drawn once
 * per fill and then spread across the sixteen pads.
 *
 * The palette is smaller than the bank for two reasons, the second only obvious
 * once measured:
 *
 *  1. An independent per-pad weighted draw can only tilt the odds, and a tilt is
 *     a weak instrument: any single fill could still land seven pads on one
 *     voice.
 *  2. Drawing sixteen distinct voices overcorrects. Sixteen of twenty-four
 *     presets is two thirds of the table in every fill, so every mode ends up
 *     with nearly the same marginal distribution and the palettes become
 *     indistinguishable (the mode-to-mode total-variation distances got worse,
 *     most pairs landing under 0.1).
 *
 * So the mix names about ten voices, each of which then speaks on one or two
 * pads. That is enough repetition to sound like a deliberate cast and enough
 * absence to make one mode's cast different from another's.
 *
 * The `any` slots are wildcards and they earn their place: they are what lets a
 * clean announcer read alien gibberish. Within a slot the mode's weighting
 * (below) decides which voices, so DEEP TIME still reaches for the chestiest
 * clean voices.
 */
export const ROLE_MIX: Record<PopulateMode, readonly RoleSlot[]> = {
  // The two grab-bag modes: the widest casts, and the most wildcards.
  scifi: [
    { pool: 'clean', count: 5 },
    { pool: 'damaged', count: 2 },
    { pool: 'any', count: 4 },
  ],
  radio: [
    { pool: 'clean', count: 6 },
    { pool: 'damaged', count: 2 },
    { pool: 'any', count: 3 },
  ],
  // Invented speech wants the voices with no dictionary to be confused by.
  alien: [
    { pool: 'destroyed', count: 4 },
    { pool: 'damaged', count: 4 },
    { pool: 'any', count: 2 },
  ],
  // Ritual: composed and unhurried, with just enough damage to unsettle.
  litany: [
    { pool: 'clean', count: 6 },
    { pool: 'damaged', count: 3 },
    { pool: 'any', count: 1 },
  ],
  // An interrogator's question has to land AS a question.
  empathy: [
    { pool: 'clean', count: 8 },
    { pool: 'damaged', count: 1 },
    { pool: 'any', count: 1 },
  ],
  // A shortwave operator reading a form: flat, and almost never damaged.
  numbers: [
    { pool: 'clean', count: 8 },
    { pool: 'damaged', count: 1 },
    { pool: 'any', count: 1 },
  ],
  // A warning with nobody left behind it.
  deeptime: [
    { pool: 'clean', count: 6 },
    { pool: 'damaged', count: 3 },
    { pool: 'any', count: 1 },
  ],
  // Clinical: a technician reading an entry, wanting nothing from it.
  anomaly: [
    { pool: 'clean', count: 8 },
    { pool: 'damaged', count: 1 },
    { pool: 'any', count: 1 },
  ],
};

/**
 * The intelligibility floor: how many destroyed voices a fill may carry.
 *
 * The mix alone cannot promise this. A wildcard slot draws from the whole
 * table, so a mode with several wildcards can land several destroyed voices and
 * the cap would be a tendency rather than a bound. It is enforced after the
 * draw instead, so a test can assert it.
 *
 * Only the SCI-FI and RADIO caps are live: they are the two grab bags, and the
 * only mixes with more than one wildcard. Measured over 20,000 fills each with
 * the cap removed: SCI-FI reaches 7 destroyed pads and breaches 2 in 16.5% of
 * fills, RADIO reaches 6 and breaches in 10.1%. There the swap is load-bearing.
 *
 * The other five are dead config, kept for the same reason the denylist keeps
 * its unconstructible terms: they cost nothing and the mixes may be retuned.
 * Uncapped, LITANY, EMPATHY, NUMBERS, DEEP TIME and ANOMALY never exceed 2
 * destroyed pads at all, since one wildcard can bring in at most one destroyed
 * voice and a palette voice holds at most two pads. LITANY's and DEEP TIME's 3
 * is unreachable outright; the other three sit at exactly the ceiling.
 * `enforceFloor` never fires for any of them, so do not read their presence
 * here as evidence that it does. Do not widen a mix to make a cap load-bearing:
 * the palettes are tuned and the caps are the cheap half.
 *
 * ALIEN is absent deliberately: destroyed voices are the mode.
 */
export const MAX_DESTROYED: Partial<Record<PopulateMode, number>> = {
  scifi: 2,
  radio: 2,
  empathy: 2,
  anomaly: 2,
  numbers: 2,
  litany: 3,
  deeptime: 3,
};

/**
 * `count` distinct items, drawn with weight (Efraimidis-Spirakis): give each
 * candidate a key of `random ^ (1/weight)` and keep the highest `count`. One
 * pass, no replacement, and a heavier weight genuinely raises an item's chance
 * of surviving rather than merely being pickable more often.
 *
 * Distinctness is the point. Independent weighted picks put 11.8 distinct
 * voices in a bank of 16 and, at worst, eleven pads on four voices.
 */
function takeDistinct(
  rng: Rng,
  candidates: readonly VoicePreset[],
  count: number,
  weight: (p: VoicePreset) => number,
): VoicePreset[] {
  if (count <= 0 || candidates.length === 0) return [];
  const keyed = candidates.map((preset) => {
    const w = Math.max(weight(preset), Number.MIN_VALUE);
    // rng.next() can return exactly 0; ** with a tiny base is still 0, which
    // simply sorts last, so no guard is needed beyond a non-zero weight.
    return { preset, key: rng.next() ** (1 / w) };
  });
  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, count).map((k) => k.preset);
}

/**
 * How hard a mode commits to its palette.
 *
 * The affinities produce weights roughly in 1..11, and at those ratios a
 * reservoir drawing eight voices out of a fifteen-strong clean band takes
 * almost the whole band whatever the mode wants; measured, the three clean
 * registers sat 0.067 to 0.076 apart, which is to say indistinguishable.
 * Raising every weight to this power widens the ratios without changing their
 * order, so each mode's top choices win the draw far more often and the
 * palettes separate. It is the single knob for "how typecast is this mode".
 */
const PALETTE_SHARPNESS = 4;

/** A mode's weighting, sharpened; a mode with no bias stays flat. */
function sharpened(bias?: (p: VoicePreset) => number): (p: VoicePreset) => number {
  if (!bias) return () => 1;
  return (p) => Math.max(bias(p), 0) ** PALETTE_SHARPNESS;
}

/** Fisher-Yates over a copy. */
function shuffled<T>(items: readonly T[], rng: Rng): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * The voices for one fill, in pad order: `BANK_SIZE` of them, composed to the
 * mode's role mix, distinct wherever the table allows, and shuffled so the mix
 * is not legible as a pattern down the bank.
 */
export function drawVoices(
  mode: PopulateMode,
  rng: Rng,
  usable: (p: VoicePreset) => boolean = ANY_VOICE,
): string[] {
  const weight = sharpened(VOICE_BIAS[mode]);
  const taken = new Set<string>();
  const palette: VoicePreset[] = [];

  const take = (pool: (p: VoicePreset) => boolean, count: number): void => {
    const candidates = VOICE_PRESETS.filter((p) => usable(p) && pool(p) && !taken.has(p.id));
    for (const preset of takeDistinct(rng, candidates, count, weight)) {
      taken.add(preset.id);
      palette.push(preset);
    }
  };

  for (const slot of ROLE_MIX[mode]) take(VOICE_POOLS[slot.pool], slot.count);
  // A pool can run dry (`destroyed` holds four, so a mode asking for four
  // leaves none for a later slot). Top up rather than returning a short palette.
  if (palette.length === 0) take(VOICE_POOLS.any, 1);
  if (palette.length === 0)
    return Array.from({ length: BANK_SIZE }, () => VOICE_PRESETS[0]?.id ?? '');

  // Spread the palette across the bank: round-robin, so every voice speaks on
  // one or two pads and none dominates. Shuffled twice: once so the palette
  // order does not decide who gets the extra pad, once so the mix is not
  // legible as a pattern down the bank.
  const cast = shuffled(palette, rng);
  const pads = Array.from({ length: BANK_SIZE }, (_, i) => cast[i % cast.length]);
  return shuffled(enforceFloor(mode, pads, rng, usable), rng).map((p) => p.id);
}

/**
 * Swap destroyed voices past the mode's cap for unused intelligible ones. The
 * wildcard slots are the leak this closes; the swap keeps their variety
 * everywhere it does not collide with the floor.
 */
function enforceFloor(
  mode: PopulateMode,
  pads: VoicePreset[],
  rng: Rng,
  usable: (p: VoicePreset) => boolean,
): VoicePreset[] {
  const cap = MAX_DESTROYED[mode];
  if (cap === undefined) return pads;
  const excess = pads.filter(VOICE_POOLS.destroyed).length - cap;
  if (excess <= 0) return pads;

  const chosen = new Set(pads.map((p) => p.id));
  const weight = sharpened(VOICE_BIAS[mode]);
  const replacements = takeDistinct(
    rng,
    VOICE_PRESETS.filter((p) => usable(p) && !VOICE_POOLS.destroyed(p) && !chosen.has(p.id)),
    excess,
    weight,
  );
  // Counted positionally, not by id: one voice can hold two pads, and only the
  // pad past the cap may go. Keying the swap on the id would retire both.
  let seen = 0;
  let next = 0;
  return pads.map((p) => {
    if (!VOICE_POOLS.destroyed(p)) return p;
    seen += 1;
    if (seen <= cap || next >= replacements.length) return p;
    return replacements[next++];
  });
}

/** One pad's worth of the plan: what it says, and in whose voice. */
export interface PadPlan {
  text: string;
  /** A `VOICE_PRESETS` id, applied through the normal preset-stamp path. */
  presetId: string;
}

/**
 * `count` distinct lines, drawn without replacement. A partial Fisher-Yates over
 * a copy: the corpora are module constants and shuffling one in place would
 * quietly reorder it for the rest of the session.
 */
function sampleDistinct(
  corpus: readonly string[],
  count: number,
  rng: Rng,
  exclude: ReadonlySet<string> = EMPTY_EXCLUDE,
): string[] {
  // Excluded lines are dropped from the pool, not rejected after drawing, but
  // only while enough remain. A corpus that would be left short goes back to
  // the full one: repeating a line beats handing back an empty pad.
  const trimmed = exclude.size > 0 ? corpus.filter((line) => !exclude.has(line)) : corpus;
  const pool = (trimmed.length >= count ? trimmed : corpus).slice();
  const take = Math.min(count, pool.length);
  for (let i = 0; i < take; i++) {
    const j = rng.int(i, pool.length - 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  // A corpus smaller than the bank wraps rather than leaving pads empty; the
  // shipped corpora are three times the bank, so this is a guard, not a path.
  const out = pool.slice(0, take);
  while (out.length < count) out.push(pool[out.length % take]);
  return out;
}

/** Re-draws before a colliding generated line is simply allowed to repeat. */
const GENERATOR_TRIES = 12;

/**
 * `count` distinct results from a generator, re-drawing a collision within a
 * budget and then accepting it: a bank of sixteen must always come back full,
 * and a generator with a small frame set can legitimately run out of new ones.
 */
function distinctFrom(
  count: number,
  rng: Rng,
  make: (rng: Rng) => string,
  exclude: ReadonlySet<string> = EMPTY_EXCLUDE,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const unwanted = (line: string): boolean => seen.has(line) || exclude.has(line);
  for (let i = 0; i < count; i++) {
    let line = make(rng);
    for (let t = 0; t < GENERATOR_TRIES && unwanted(line); t++) line = make(rng);
    seen.add(line);
    out.push(line);
  }
  return out;
}

export interface PopulateOptions {
  /**
   * Lines this fill should avoid, normally the lines the last fill of this
   * mode used, so pressing a genre twice gives sixteen new ones instead of
   * repeating a third of them.
   *
   * Advisory, not a guarantee: a corpus of fifty asked for sixteen twice over
   * still has thirty-four left, but a corpus that ran out would rather repeat
   * a line than hand back a short bank.
   *
   * `populateBank` in app/actions.ts keeps the per-mode memory this is fed from, so
   * the planner itself stays pure: it is told what to avoid rather than
   * remembering anything.
   */
  exclude?: ReadonlySet<string>;
  /**
   * Whether the neural voice may be cast. Defaults to true. A fill nobody asked
   * for (the first visit, or a whole-board re-roll) leaves it out, because its
   * first use downloads an 80 MB model, which is not something to start on a
   * phone without being asked.
   */
  neural?: boolean;
}

/**
 * Plan one bank's worth of pads, exactly `BANK_SIZE` of them, in slot order.
 *
 * Pure: same mode and same seed, same plan, every time. The caller writes them
 * onto pads (and owns the confirm, since a populate overwrites a bank).
 */
export function planPopulate(mode: PopulateMode, rng: Rng, opts: PopulateOptions = {}): PadPlan[] {
  const exclude = opts.exclude ?? EMPTY_EXCLUDE;
  const corpus = corpusFor(mode);
  const texts = corpus
    ? sampleDistinct(corpus, BANK_SIZE, rng, exclude)
    : mode === 'numbers'
      ? distinctFrom(BANK_SIZE, rng, numbersBroadcast, exclude)
      : alienFill(BANK_SIZE, rng, exclude);

  const usable = opts.neural === false ? NOT_NEURAL : ANY_VOICE;
  const voices = drawVoices(mode, rng, usable);
  return texts.map((text, i) => ({ text, presetId: voices[i] }));
}

const ANY_VOICE = (): boolean => true;
const NOT_NEURAL = (p: VoicePreset): boolean => p.engineId !== 'kokoro';

const BANK_COUNT = PAD_COUNT / BANK_SIZE;

/** One bank of a whole-board plan: its style, and its pads in slot order. */
export interface BankPlan {
  mode: PopulateMode;
  pads: PadPlan[];
}

export interface BoardPlanOptions {
  /** The lines to avoid for a given mode; see `PopulateOptions.exclude`. */
  excludeFor?: (mode: PopulateMode) => ReadonlySet<string> | undefined;
}

/**
 * Plan every bank at once, each in a different style, in bank order. The
 * styles are drawn without replacement, so a board never has two banks of the
 * same thing. The neural voice is left out; see `PopulateOptions.neural`.
 */
export function planBoard(rng: Rng, opts: BoardPlanOptions = {}): BankPlan[] {
  const modes = shuffled(
    POPULATE_MODES.map((m) => m.id),
    rng,
  ).slice(0, BANK_COUNT);
  return modes.map((mode) => ({
    mode,
    pads: planPopulate(mode, rng, { exclude: opts.excludeFor?.(mode), neural: false }),
  }));
}

/**
 * The starter groove, one lane per entry, as step indexes into a two-bar cell
 * of sixteen eighth notes: the downbeats, the backbeats, and two off-beat
 * answers. Sparse on purpose, because every hit is a whole spoken line.
 */
const STARTER_CELL: readonly (readonly number[])[] = [[0, 8], [4, 12], [6], [11]];
const STARTER_CELL_STEPS = 16;

/** Whether any lane of the pattern has a step switched on. */
export function patternHasSteps(pattern: SequencerPattern): boolean {
  return Object.values(pattern.rows).some((row) => row.includes(true));
}

/**
 * Starter lanes for a pattern that has none, built from the given pads (one
 * bank, in slot order). The shortest lines get the lanes, because a short line
 * sits in a groove and a long one smears across it; the shortest of all gets
 * the busiest lane. The cell repeats to fill `stepCount`, or is cut short by it.
 * Lanes come back in slot order, which is the order the drawer lists them.
 */
export function starterRows(
  pads: readonly Pick<Pad, 'id' | 'text'>[],
  stepCount: number,
): Record<PadId, boolean[]> {
  const voiced = pads.filter((pad) => pad.text.trim() !== '');
  const byLength = voiced
    .map((pad, slot) => ({ pad, slot }))
    .sort((a, b) => a.pad.text.length - b.pad.text.length || a.slot - b.slot)
    .slice(0, STARTER_CELL.length);
  const lanes = byLength.map((entry, lane) => ({ ...entry, hits: STARTER_CELL[lane] }));
  lanes.sort((a, b) => a.slot - b.slot);
  const rows: Record<PadId, boolean[]> = {};
  for (const { pad, hits } of lanes) {
    rows[pad.id] = Array.from({ length: stepCount }, (_, i) =>
      hits.includes(i % STARTER_CELL_STEPS),
    );
  }
  return rows;
}

/**
 * A fresh board with every bank already filled, for a first visit: an empty
 * grid gives a newcomer nothing to press. Bank A also gets a starter pattern so
 * PLAY does something straight away. Loops and the effects stay at their
 * defaults.
 */
export function populatedBoard(rng: Rng): Board {
  const board = defaultBoardState();
  for (const [bank, plan] of planBoard(rng).entries()) {
    for (const [slot, entry] of plan.pads.entries()) {
      const pad = board.pads[bank * BANK_SIZE + slot];
      const preset = presetById(entry.presetId);
      pad.text = entry.text;
      if (preset) Object.assign(pad, presetFields(preset));
    }
  }
  board.pattern.rows = starterRows(board.pads.slice(0, BANK_SIZE), board.pattern.stepCount);
  return board;
}
