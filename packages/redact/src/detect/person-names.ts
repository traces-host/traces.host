import { FIRST_NAMES, LAST_NAMES } from "../surrogates/data.js";

/**
 * Common given names and surnames from many cultures, lowercase, for recognising that a phrase
 * is a person's name (docs/plans/PRODUCTION_READINESS_PLAN.md §R16). Separate from the surrogate
 * lists so recognition can grow without changing synthetic output. Not exhaustive: a name missing
 * here is still redacted where it was found, and spread through the trace when none of its words
 * is a common English word.
 */

function words(s: string): string[] {
  return s.split(/\s+/).filter(Boolean);
}

const GIVEN = words(`
  aaron abigail adam adrian aidan alan albert alex alexander alexandra alexis alice alicia allison
  amanda amber amelia amy andrea andrew angela anna anne anthony antonio april arthur ashley
  audrey austin ava barbara bartholomew beatrice ben benjamin bernard beth betty beverly bill
  billy blake bob bobby bonnie brad bradley brandon brenda brian brittany brooke bruce bryan
  caleb cameron carl carla carlos carol caroline carolyn catherine charles charlie charlotte
  cheryl chris christian christina christine christopher cindy claire clara claude clifford
  cody colin connor craig crystal cynthia dale dan daniel danielle danny david dean deborah
  debra denise dennis derek diana diane dolores donald donna doris dorothy douglas dylan earl
  eddie edith edward eileen elaine eleanor elijah elizabeth ella ellen emily emma eric erica
  erik ethan eugene eva evan evelyn florence frances francis francisco frank fred frederick
  gabriel gail gary george gerald gina gloria gordon grace greg gregory hailey harold harry
  hazel heather heidi helen henry herbert holly howard hugh ian irene isaac isabella jack
  jacob jacqueline jake james jamie jane janet janice jared jason jean jeffrey jennifer jeremy
  jerry jesse jessica jill joan joanne joe joel john johnny jonathan jordan jose joseph joshua
  joyce juan judith judy julian julie justin karen katherine kathleen kathryn kathy katie
  keith kelly kenneth kevin kimberly kyle larry laura lauren lawrence leah lee leonard leslie
  lillian lily linda lisa logan lois lori louis louise lucas lucy luis luke lynn madison
  margaret maria marie marilyn mark martha martin marvin mary matthew megan melanie melissa
  michael michelle mildred molly monica nancy natalie nathan nathaniel nicholas nicole norma
  oliver olivia pamela patricia patrick paul paula peggy peter philip phillip rachel ralph
  randy raymond rebecca regina richard rita robert roberto robin roger ronald rosemary roy
  russell ruth ryan sally samantha samuel sandra sarah scott sean seth sharon shawn shirley
  sophia sophie stanley stephanie stephen steven susan sylvia tammy teresa terry theresa thomas
  tiffany timothy tina todd tony tracy travis tyler valerie vanessa victoria vincent virginia
  walter wanda wayne wendy william willie zachary
  aleksandr alexei anastasia andrzej antoine aurelien bastien bjorn camille carsten chiara
  cristina dariusz dmitry elena elif emre enrique ewa fabian fatima federico fernando florian
  francesca franz giovanni giuseppe gunther hans heinrich helga ines ingrid isabelle jakub
  jan javier jens joao jorge jurgen kai karl katarzyna klaus lars laurent lorenzo lukas magnus
  manuel marcel marek marta mateusz matteo mehmet mikhail nikolai olga pablo pedro pierre piotr
  rafael ricardo sergio silvia stefan sven thierry tomasz ulrich vladimir wojciech yusuf
  aarav aditya akash amit ananya anil arjun deepak divya gaurav kavya krishna lakshmi manish
  neha pooja prakash rajesh ravi rohan sanjay shreya sunil suresh vijay vikram
  hiroshi kenji takeshi yuki haruki sakura yumi akiko daichi ren sora
  wei li ming jun hui xin yan hao lei jie ying fang min jing
  ahmed ali hassan hussein karim khalid mohammed muhammad mustafa omar youssef zahra layla
  amara chidi chinedu emeka ngozi oluwaseun tunde kwame kofi abena ama
`);

const SURNAMES = words(`
  smith johnson williams brown jones garcia miller davis rodriguez martinez hernandez lopez
  gonzalez wilson anderson thomas taylor moore jackson martin lee perez thompson white harris
  sanchez clark ramirez lewis robinson walker young allen king wright scott torres nguyen hill
  flores green adams nelson baker hall rivera campbell mitchell carter roberts gomez phillips
  evans turner diaz parker cruz edwards collins reyes stewart morris morales murphy cook rogers
  gutierrez ortiz morgan cooper peterson bailey reed kelly howard ramos kim cox ward richardson
  watson brooks chavez wood james bennett gray mendoza ruiz hughes price alvarez castillo
  sanders patel myers long ross foster jimenez powell jenkins perry russell sullivan bell
  coleman butler henderson barnes gonzales fisher vasquez simmons romero jordan patterson
  alexander hamilton graham reynolds griffin wallace moreno west cole hayes bryant herrera
  gibson ellis tran medina aguilar stevens murray ford castro marshall owens harrison
  fernandez mcdonald woods washington kennedy wells vargas henry chen freeman webb tucker
  guzman burns crawford olson simpson porter hunter gordon mendez silva shaw snyder mason
  dixon munoz hunt hicks holmes palmer wagner black robertson boyd rose stone salazar fox
  warren mills meyer rice schmidt garza daniels ferguson nichols stephens soto weaver ryan
  gardner payne grant dunn kelley spencer hawkins arnold pierce vazquez hansen peters santos
  hart bradley knight elliott cunningham duncan armstrong hudson carroll lane riley andrews
  ferreira pereira oliveira costa rodrigues almeida carvalho gomes martins araujo ribeiro
  sousa souza barbosa lima teixeira moreira correia cardoso nunes mendes rocha dias castro
  muller schneider fischer weber becker hoffmann schulz koch richter klein wolf schroder
  neumann schwarz zimmermann braun hofmann hartmann lange werner krause lehmann kohler
  rossi russo ferrari esposito bianchi romano colombo ricci marino greco bruno gallo conti
  dubois durand leroy moreau laurent lefebvre michel bernard petit roux fournier girard
  kowalski nowak wisniewski wojcik kowalczyk kaminski lewandowski zielinski szymanski
  ivanov smirnov kuznetsov popov sokolov lebedev kozlov novikov morozov petrov volkov
  jansen devries vandenberg bakker visser smit meijer dejong mulder bos vos peters
  sato suzuki takahashi tanaka watanabe ito yamamoto nakamura kobayashi kato yoshida yamada
  wang zhang liu yang huang zhao wu zhou xu sun ma zhu hu guo he lin luo gao zheng liang
  singh kumar sharma gupta verma reddy rao iyer nair menon mehta shah joshi desai kapoor
  khan ahmed hussain rahman hassan ali malik chaudhry siddiqui qureshi
  okafor okonkwo adeyemi mensah owusu boateng mwangi otieno kamau nkosi dlamini
  oconnor obrien murphy kelly walsh byrne ryan doyle mccarthy gallagher
  andersson johansson karlsson nilsson eriksson larsson olsen hansen jensen nielsen
`);

/** Given names, from the list above and the surrogate data. */
export const KNOWN_GIVEN_NAMES: ReadonlySet<string> = new Set([
  ...GIVEN,
  ...FIRST_NAMES.map((n) => n.toLowerCase()),
]);

/** Surnames, from the list above and the surrogate data. */
export const KNOWN_SURNAMES: ReadonlySet<string> = new Set([
  ...SURNAMES,
  ...LAST_NAMES.map((n) => n.toLowerCase()),
]);

/** True for a known given name or surname (lowercase input). */
export function knownNameWord(lower: string): boolean {
  return KNOWN_GIVEN_NAMES.has(lower) || KNOWN_SURNAMES.has(lower);
}
