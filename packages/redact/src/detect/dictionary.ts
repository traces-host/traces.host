/**
 * Common English words and common command-line tool names, lowercase. Used where a value found
 * in one place would otherwise be redacted everywhere in a trace (docs/plans/
 * PRODUCTION_READINESS_PLAN.md §R16, §R17): a private MCP server called `context` or a "name"
 * of `Hello World` must not turn every "context" or `"Hello World"` in code into a placeholder.
 * Not exhaustive: words missing here only fall back to the other checks.
 */

function set(words: string): ReadonlySet<string> {
  return new Set(words.split(/\s+/).filter(Boolean));
}

export const ENGLISH_WORDS: ReadonlySet<string> = set(`
  a able about above accept access account across act action active activity actual add
  address admin advance advice after again against age agent ago agree ahead aid aim air alarm
  album alert alias align all allow almost alone along already also alter always among amount
  analysis analyze anchor angle animal announce annual answer any anyone anything api app appeal
  appear apple apply approach approve archive area argue argument arm around array arrive art
  article artifact ask asset assign assist assume async atom attach attack attempt attend
  attention audio audit author auto available avoid await award aware away axis baby back
  background backup bad badge bag balance ball band bank bar base basic basket batch battle beach
  bear beat beautiful become bed before begin behavior behind believe bell belong below belt
  bench benefit best better between beyond big bill bin bind bird birth bit black blank blend
  block blog blood blow blue board boat body bold bone book boost boot border born both bottle
  bottom bound box brain branch brand bread break breaking breakfast bridge brief bright bring
  broad broken brown brush buck bucket budget buffer bug build builder building bulk bundle
  burn bus business busy button buy buyer byte cable cache cake calendar call calm camera camp
  campaign can cancel candidate cap capital capture car card care career careful carry cart case
  cash cast cat catalog catch category cause cell center central chain chair challenge champion
  chance change channel chapter char character charge chart chat cheap check chef chest chief
  child choice choose chunk church circle citizen city civil claim class classic clean clear
  click client climb clip clock clone close cloud club cluster coach coast code coffee cold
  collect collection college color column combine come comfort command comment commit common
  community company compare compass compile complete complex component compose compute concept
  concern condition conduct config confirm conflict connect connection console constant
  consumer contact contain container content context continue contract control convert cook
  cool copy core corner correct cost could council count counter country couple course court
  cover crack craft crash create creative credit crew crime crisis critical crop cross crowd
  crown crypto culture cup current cursor curve custom customer cut cycle daemon daily damage
  dance danger dark dash data database date dawn day dead deal dear death debate debug decide
  decision deck declare decode deep default defeat defend define degree delay delete deliver
  delta demand demo deny depend deploy deposit depth describe desert design desk detail detect
  develop device dialog diamond diet diff differ digital dinner direct direction director dirty
  disable discover discuss disk display distance distinct dive divide doc dock doctor document
  dog dollar domain door dot double down download draft drag drain draw drawer dream dress drift
  drill drink drive driver drop drug dry dual duck due dump during dust duty dynamic each eager
  eagle early earn earth ease east easy eat echo edge edit editor education effect effort egg
  either elect element elite else email embed emerge empty enable encode end enemy energy engine
  enjoy enough ensure enter entire entry environment equal error escape essay estate event ever
  every evidence exact exam example except exchange execute exercise exist exit expand expect
  expert explain explore export express extend extra eye face fact factor fail fair faith fall
  false family fan far farm fast fat father fault favor fear feature fee feed feel fellow few
  fiber field fight figure file fill film filter final finance find fine finger finish fire firm
  first fish fit fix flag flash flat flex flight float floor flow flower fly focus fold folder
  follow font food foot force forest forget fork form format former forward found frame free
  fresh friend front frost fruit full fun function fund future gain game gap garden gas gate
  gather gauge general generate gentle get ghost gift girl give glad glass global glory glow go
  goal gold golden good govern grab grade grain grand grant graph grass gray great green grid
  ground group grow growth guard guess guest guide gun habit hair half hall hammer hand handle
  hang happen happy harbor hard harvest hash hat have head header health hear heart heat heavy
  height hello help hero hidden hide high highlight hill hint hire history hit hold hole holiday
  home honey hook hope horse host hot hotel hour house however huge human hunt hunter hurry icon
  icons idea identity idle ignore image impact import improve include income index indicate
  industry info inform initial inner input insert inside insight inspect install instance
  instead insure intent interest interface internal invite invoice issue item iron island jail
  job join joint joke journal journey joy judge juice jump junior just keen keep kernel key kid
  kill kind king kit kitchen knife knot know label labor lack lady lake land lane language large
  laser last late launch law lawn layer layout lazy lead leader leaf learn least leave left leg
  legal lemon length lens less lesson let letter level library license lift light like limit
  line link lion list listen little live load loan local lock log logic login long look loop
  lose loss lot loud love low luck lunch machine magic mail main major make man manage manager
  map margin mark market mask mass master match material matter max maybe meal mean measure
  meat media medium meet member memory mental menu merge mesh message metal meter method middle
  might mile milk mind mine minor minute mirror miss mission mix mobile mode model modern module
  moment money monitor mono month mood moon more morning most mother motion motor mount mountain
  mouse mouth move movie much music must mutable mutate name narrow nation native natural nature
  near neck need needs nerve nest net network never new news next nice night noble node noise
  none normal north note nothing notice novel now null number nurse oak object observe ocean
  odd off offer office often oil old omit once one online only open option orange order organ
  origin other outer output outside oven over overflow owner pace pack package pad page pain
  paint pair palace palm panel paper parade parent park parse part partner party pass past
  patch path patient pattern pause pay peace peak pen people pepper perfect period permit person
  phase phone photo phrase piano pick picture piece pilot pin pine pink pipe pitch pixel place
  plain plan plane planet plant plate platform play player please plot plug plus pocket poem
  point pole police policy polish pool poor pop port portal post pot pound power practice
  praise predict prefer prepare present press pretty prevent price pride prime print priority
  prison private prize probe process produce product profile profit program progress project
  promise prompt proof proper property protect proud prove provide proxy public pull pulse pump
  punch pure purple purpose push put puzzle quality quarter query question queue quick quiet
  quit quote race radar radio rail rain raise random range rank rapid rate raw reach react read
  ready real realm reason rebel recall receive recent record recover red reduce ref refer
  reference reflect refresh region register regular reject relate relay release remote remove
  render rent repair repeat replace reply report repro request require rescue reserve reset
  resolve resource respond rest result retail retry return reveal review reward rhythm rich ride
  right ring rise risk river road robot rock role roll roof room root rope rose rough round route
  row royal rule run rush safe sail salt same sample sand save say scale scan scene schedule
  schema school science scope score screen script scroll sea search season seat second secret
  section secure see seed seek select self sell send senior sense sensor sentence serial series
  serve server service session set settle setup shadow shake shape share sharp shell shelter
  shield shift shine ship shirt shoe shoot shop short shot should show shut side sign signal
  silent silk silver simple since single sink sister site size skill skin sky sleep slice slide
  slim slot slow small smart smile smoke smooth snap snow social socket soft solar solid solve
  some song soon sort sound source south space spare spark speak special speed spell spend
  spider spirit split sport spot spray spread spring square stable staff stage stamp stand
  standard star start started starting state static station status stay steady steam steel step
  stick still stock stone stop storage store storm story straight strange stream street
  strength stress strike string strip strong structure student studio study style subject
  submit success such sudden sugar suit summary summer sun super supply support sure surface
  survey swap sweet swift switch symbol sync syntax system table tag tail take talent talk tank
  tape target task taste tax tea teach team tear tech temple temporary tenant term test text
  thank theme theory thing think thread throw thumb ticket tide tiger tight time timer tiny tip
  title today together token tone tool top topic total touch tour tower town toy trace track
  trade traffic trail train transfer transform travel tree trend trial trick trigger trip
  trouble truck true trust truth try tune turn twin type unit unique universe unlock update
  upgrade upload upper urban usage use user utility valid valley value vault vector vendor
  version very video view village virtual visit visual voice volume vote wait wake walk wall
  want war warm warn wash watch water wave way weak wealth weather web week weight welcome well
  west wheel when where while white whole wide widget wild will win wind window wine wing winter
  wire wise wish with wolf woman wonder wood word work worker world worry worth write yard year
  yellow yes yield young zero zone
  getting started hacker stack material roboto serif sans regular italic bold medium light
  semibold thin heavy outline outlined filled rounded sharp
  ledger forge hub nexus beacon atlas sentinel guardian phoenix titan apex summit prism quantum
  orbit stellar zenith matrix vertex lens scout ranger keeper warden herald courier bridge
  sync hive swarm pilot compass anchor lighthouse
`);

/** Command-line tools, editors and dev programs that are also plain words in code and prose. */
export const CLI_TOOL_NAMES: ReadonlySet<string> = set(`
  ls cat grep rg ripgrep sed awk jq yq fd find curl wget make cmake git gh npm pnpm yarn bun deno
  node python python3 pip pip3 uv cargo rustc go docker podman kubectl helm terraform tofu aws
  gcloud az xcodebuild xcrun xcode swift adb fastlane gradle mvn maven java javac ssh scp rsync tar
  zip unzip ps top htop kill tmux screen vim nvim nano emacs code cursor less more head tail sort
  uniq wc diff patch man which env echo printf sudo brew apt yum dnf pacman semgrep snyk trivy
  unity blender ffmpeg imagemagick magick convert pandoc mermaid mmdc playwright puppeteer
  selenium cypress jest vitest pytest eslint prettier biome tsc esbuild vite webpack rollup
  turbo nx bazel ninja meson clang gcc llvm lldb gdb valgrind strace perf sqlite sqlite3 psql
  mysql redis-cli mongosh duckdb clickhouse ollama huggingface-cli serena shadcn
  ref context browser computer desktop terminal shell console filesystem fetch memory time
  search docs notes tasks todo calendar mail email chat sheets drive storage files database
  db sql graph knowledge thinking reasoning planner agent agents assistant magic mcp
`);
