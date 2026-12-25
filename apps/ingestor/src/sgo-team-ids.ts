import type { SGOResolvedEvent } from './sgo-fetcher.js';

/** For each feed league, SGO's team id to our team's `participants.external_id`. */
export type SgoTeamIds = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * WNBA and college teams were added to the catalog with our own ids. Each line here is a
 * reviewed match, never a guess from a name: a wrong one credits results to the wrong team.
 * WNBA and NCAAF ids were read from SGO's `/teams` on 2026-12-25. SGO listed no football team
 * for Chicago State, New Haven, West Florida, West Georgia.
 * NCAAB stays empty, and refused, until our catalog has its teams. (WORK-2026122592)
 */
export const SGO_TEAM_IDS: SgoTeamIds = {
  WNBA: {
    ATLANTA_DREAM_WNBA: 'unit-talk:wnba:atlanta-dream',
    CHICAGO_SKY_WNBA: 'unit-talk:wnba:chicago-sky',
    CONNECTICUT_SUN_WNBA: 'unit-talk:wnba:connecticut-sun',
    DALLAS_WINGS_WNBA: 'unit-talk:wnba:dallas-wings',
    GOLDEN_STATE_VALKYRIES_WNBA: 'unit-talk:wnba:golden-state-valkyries',
    INDIANA_FEVER_WNBA: 'unit-talk:wnba:indiana-fever',
    LAS_VEGAS_ACES_WNBA: 'unit-talk:wnba:las-vegas-aces',
    LOS_ANGELES_SPARKS_WNBA: 'unit-talk:wnba:los-angeles-sparks',
    MINNESOTA_LYNX_WNBA: 'unit-talk:wnba:minnesota-lynx',
    NEW_YORK_LIBERTY_WNBA: 'unit-talk:wnba:new-york-liberty',
    PHOENIX_MERCURY_WNBA: 'unit-talk:wnba:phoenix-mercury',
    PORTLAND_WNBA: 'unit-talk:wnba:portland-fire',
    SEATTLE_STORM_WNBA: 'unit-talk:wnba:seattle-storm',
    TORONTO_TEMPO_WNBA: 'unit-talk:wnba:toronto-tempo',
    WASHINGTON_MYSTICS_WNBA: 'unit-talk:wnba:washington-mystics',
  },
  NCAAF: {
    ABILENE_CHRISTIAN_NCAAF: 'unit-talk:ncaaf:ncaa:2', // Abilene Christian University
    AIR_FORCE_NCAAF: 'unit-talk:ncaaf:ncaa:721', // U.S. Air Force Academy
    AKRON_NCAAF: 'unit-talk:ncaaf:ncaa:5', // University of Akron
    ALABAMA_AM_NCAAF: 'unit-talk:ncaaf:ncaa:6', // Alabama A&M University
    ALABAMA_NCAAF: 'unit-talk:ncaaf:ncaa:8', // University of Alabama
    ALABAMA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:7', // Alabama State University
    ALCORN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:17', // Alcorn State University
    APPALACHIAN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:27', // Appalachian State University
    ARIZONA_NCAAF: 'unit-talk:ncaaf:ncaa:29', // University of Arizona
    ARIZONA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:28', // Arizona State University
    ARKANSASPINE_BLUFF_NCAAF: 'unit-talk:ncaaf:ncaa:2678', // University of Arkansas, Pine Bluff
    ARKANSAS_NCAAF: 'unit-talk:ncaaf:ncaa:31', // University of Arkansas, Fayetteville
    ARKANSAS_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:30', // Arkansas State University
    ARMY_NCAAF: 'unit-talk:ncaaf:ncaa:725', // U.S. Military Academy
    AUBURN_NCAAF: 'unit-talk:ncaaf:ncaa:37', // Auburn University
    AUSTIN_PEAY_NCAAF: 'unit-talk:ncaaf:ncaa:43', // Austin Peay State University
    BALL_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:47', // Ball State University
    BAYLOR_NCAAF: 'unit-talk:ncaaf:ncaa:51', // Baylor University
    BETHUNECOOKMAN_NCAAF: 'unit-talk:ncaaf:ncaa:61', // Bethune-Cookman University
    BOISE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:66', // Boise State University
    BOSTON_COLLEGE_NCAAF: 'unit-talk:ncaaf:ncaa:67', // Boston College
    BOWLING_GREEN_NCAAF: 'unit-talk:ncaaf:ncaa:71', // Bowling Green State University
    BROWN_NCAAF: 'unit-talk:ncaaf:ncaa:80', // Brown University
    BRYANT_NCAAF: 'unit-talk:ncaaf:ncaa:81', // Bryant University
    BUCKNELL_NCAAF: 'unit-talk:ncaaf:ncaa:83', // Bucknell University
    BUFFALO_NCAAF: 'unit-talk:ncaaf:ncaa:86', // University at Buffalo, the State University of New York
    BUTLER_NCAAF: 'unit-talk:ncaaf:ncaa:87', // Butler University
    BYU_NCAAF: 'unit-talk:ncaaf:ncaa:77', // Brigham Young University
    CALIFORNIA_NCAAF: 'unit-talk:ncaaf:ncaa:107', // University of California, Berkeley
    CAL_POLY_NCAAF: 'unit-talk:ncaaf:ncaa:90', // California Polytechnic State University
    CAMPBELL_NCAAF: 'unit-talk:ncaaf:ncaa:115', // Campbell University
    CENTRAL_ARKANSAS_NCAAF: 'unit-talk:ncaaf:ncaa:1004', // University of Central Arkansas
    CENTRAL_CONNECTICUT_NCAAF: 'unit-talk:ncaaf:ncaa:127', // Central Connecticut State University
    CENTRAL_MICHIGAN_NCAAF: 'unit-talk:ncaaf:ncaa:129', // Central Michigan University
    CHARLESTON_SOUTHERN_NCAAF: 'unit-talk:ncaaf:ncaa:48', // Charleston Southern University
    CHARLOTTE_NCAAF: 'unit-talk:ncaaf:ncaa:458', // The University of North Carolina at Charlotte
    CHATTANOOGA_NCAAF: 'unit-talk:ncaaf:ncaa:693', // University of Tennessee at Chattanooga
    CINCINNATI_NCAAF: 'unit-talk:ncaaf:ncaa:140', // University of Cincinnati
    CLEMSON_NCAAF: 'unit-talk:ncaaf:ncaa:147', // Clemson University
    COASTAL_CAROLINA_NCAAF: 'unit-talk:ncaaf:ncaa:149', // Coastal Carolina University
    COLGATE_NCAAF: 'unit-talk:ncaaf:ncaa:153', // Colgate University
    COLORADO_NCAAF: 'unit-talk:ncaaf:ncaa:157', // University of Colorado Boulder
    COLORADO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:156', // Colorado State University
    COLUMBIA_NCAAF: 'unit-talk:ncaaf:ncaa:158', // Columbia University-Barnard College
    CORNELL_NCAAF: 'unit-talk:ncaaf:ncaa:167', // Cornell University
    DARTMOUTH_NCAAF: 'unit-talk:ncaaf:ncaa:172', // Dartmouth College
    DAVIDSON_NCAAF: 'unit-talk:ncaaf:ncaa:173', // Davidson College
    DAYTON_NCAAF: 'unit-talk:ncaaf:ncaa:175', // University of Dayton
    DELAWARE_NCAAF: 'unit-talk:ncaaf:ncaa:180', // University of Delaware
    DELAWARE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:178', // Delaware State University
    DRAKE_NCAAF: 'unit-talk:ncaaf:ncaa:189', // Drake University
    DUKE_NCAAF: 'unit-talk:ncaaf:ncaa:193', // Duke University
    DUQUESNE_NCAAF: 'unit-talk:ncaaf:ncaa:194', // Duquesne University
    EASTERN_ILLINOIS_NCAAF: 'unit-talk:ncaaf:ncaa:201', // Eastern Illinois University
    EASTERN_KENTUCKY_NCAAF: 'unit-talk:ncaaf:ncaa:202', // Eastern Kentucky University
    EASTERN_MICHIGAN_NCAAF: 'unit-talk:ncaaf:ncaa:204', // Eastern Michigan University
    EASTERN_WASHINGTON_NCAAF: 'unit-talk:ncaaf:ncaa:207', // Eastern Washington University
    EAST_CAROLINA_NCAAF: 'unit-talk:ncaaf:ncaa:196', // East Carolina University
    EAST_TENNESSEE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:198', // East Tennessee State University
    ELON_NCAAF: 'unit-talk:ncaaf:ncaa:1068', // Elon University
    FLORIDA_AM_NCAAF: 'unit-talk:ncaaf:ncaa:228', // Florida A&M University
    FLORIDA_ATLANTIC_NCAAF: 'unit-talk:ncaaf:ncaa:229', // Florida Atlantic University
    FLORIDA_INTERNATIONAL_NCAAF: 'unit-talk:ncaaf:ncaa:231', // Florida International University
    FLORIDA_NCAAF: 'unit-talk:ncaaf:ncaa:235', // University of Florida
    FLORIDA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:234', // Florida State University
    FORDHAM_NCAAF: 'unit-talk:ncaaf:ncaa:236', // Fordham University
    FRESNO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:96', // California State University, Fresno
    FURMAN_NCAAF: 'unit-talk:ncaaf:ncaa:244', // Furman University
    GARDNERWEBB_NCAAF: 'unit-talk:ncaaf:ncaa:1092', // Gardner-Webb University
    GEORGETOWN_NCAAF: 'unit-talk:ncaaf:ncaa:251', // Georgetown University
    GEORGIA_NCAAF: 'unit-talk:ncaaf:ncaa:257', // University of Georgia
    GEORGIA_SOUTHERN_NCAAF: 'unit-talk:ncaaf:ncaa:253', // Georgia Southern University
    GEORGIA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:254', // Georgia State University
    GEORGIA_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:255', // Georgia Institute of Technology
    GRAMBLING_NCAAF: 'unit-talk:ncaaf:ncaa:261', // Grambling State University
    HAMPTON_NCAAF: 'unit-talk:ncaaf:ncaa:270', // Hampton University
    HARVARD_NCAAF: 'unit-talk:ncaaf:ncaa:275', // Harvard University
    HAWAII_NCAAF: 'unit-talk:ncaaf:ncaa:277', // University of Hawaii, Manoa
    HOLY_CROSS_NCAAF: 'unit-talk:ncaaf:ncaa:285', // College of the Holy Cross
    HOUSTON_CHRISTIAN_NCAAF: 'unit-talk:ncaaf:ncaa:287', // Houston Christian University
    HOUSTON_NCAAF: 'unit-talk:ncaaf:ncaa:288', // University of Houston
    HOWARD_NCAAF: 'unit-talk:ncaaf:ncaa:290', // Howard University
    IDAHO_NCAAF: 'unit-talk:ncaaf:ncaa:295', // University of Idaho
    IDAHO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:294', // Idaho State University
    ILLINOIS_NCAAF: 'unit-talk:ncaaf:ncaa:301', // University of Illinois Urbana-Champaign
    ILLINOIS_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:299', // Illinois State University
    INCARNATE_WORD_NCAAF: 'unit-talk:ncaaf:ncaa:2743', // University of the Incarnate Word
    INDIANA_NCAAF: 'unit-talk:ncaaf:ncaa:306', // Indiana University, Bloomington
    INDIANA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:305', // Indiana State University
    IOWA_NCAAF: 'unit-talk:ncaaf:ncaa:312', // University of Iowa
    IOWA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:311', // Iowa State University
    JACKSONVILLE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:315', // Jacksonville State University
    JACKSON_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:314', // Jackson State University
    JAMES_MADISON_NCAAF: 'unit-talk:ncaaf:ncaa:317', // James Madison University
    KANSAS_NCAAF: 'unit-talk:ncaaf:ncaa:328', // University of Kansas
    KANSAS_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:327', // Kansas State University
    KENNESAW_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:1157', // Kennesaw State University
    KENTUCKY_NCAAF: 'unit-talk:ncaaf:ncaa:334', // University of Kentucky
    KENT_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:331', // Kent State University
    LAFAYETTE_NCAAF: 'unit-talk:ncaaf:ncaa:342', // Lafayette College
    LAMAR_NCAAF: 'unit-talk:ncaaf:ncaa:346', // Lamar University
    LEHIGH_NCAAF: 'unit-talk:ncaaf:ncaa:352', // Lehigh University
    LIBERTY_NCAAF: 'unit-talk:ncaaf:ncaa:355', // Liberty University
    LINDENWOOD_NCAAF: 'unit-talk:ncaaf:ncaa:30136', // Lindenwood University
    LONG_ISLAND_UNIVERSITY_NCAAF: 'unit-talk:ncaaf:ncaa:361', // Long Island University
    LOUISIANA_NCAAF: 'unit-talk:ncaaf:ncaa:671', // University of Louisiana at Lafayette
    LOUISIANA_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:366', // Louisiana Tech University
    LOUISVILLE_NCAAF: 'unit-talk:ncaaf:ncaa:367', // University of Louisville
    LSU_NCAAF: 'unit-talk:ncaaf:ncaa:365', // Louisiana State University
    MAINE_NCAAF: 'unit-talk:ncaaf:ncaa:380', // University of Maine
    MARIST_NCAAF: 'unit-talk:ncaaf:ncaa:386', // Marist University
    MARSHALL_NCAAF: 'unit-talk:ncaaf:ncaa:388', // Marshall University
    MARYLAND_NCAAF: 'unit-talk:ncaaf:ncaa:392', // University of Maryland, College Park
    MCNEESE_NCAAF: 'unit-talk:ncaaf:ncaa:402', // McNeese State University
    MEMPHIS_NCAAF: 'unit-talk:ncaaf:ncaa:404', // University of Memphis
    MERCER_NCAAF: 'unit-talk:ncaaf:ncaa:406', // Mercer University
    MERCYHURST_NCAAF: 'unit-talk:ncaaf:ncaa:408', // Mercyhurst University
    MERRIMACK_NCAAF: 'unit-talk:ncaaf:ncaa:410', // Merrimack College
    MIAMI_NCAAF: 'unit-talk:ncaaf:ncaa:415', // University of Miami (Florida)
    MIAMI_OH_NCAAF: 'unit-talk:ncaaf:ncaa:414', // Miami University (Ohio)
    MICHIGAN_NCAAF: 'unit-talk:ncaaf:ncaa:418', // University of Michigan
    MICHIGAN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:416', // Michigan State University
    MIDDLE_TENNESSEE_NCAAF: 'unit-talk:ncaaf:ncaa:419', // Middle Tennessee State University
    MINNESOTA_NCAAF: 'unit-talk:ncaaf:ncaa:428', // University of Minnesota, Twin Cities
    MISSISSIPPI_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:430', // Mississippi State University
    MISSISSIPPI_VALLEY_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:432', // Mississippi Valley State University
    MISSOURI_NCAAF: 'unit-talk:ncaaf:ncaa:434', // University of Missouri, Columbia
    MISSOURI_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:669', // Missouri State University
    MONMOUTH_NCAAF: 'unit-talk:ncaaf:ncaa:439', // Monmouth University
    MONTANA_NCAAF: 'unit-talk:ncaaf:ncaa:441', // University of Montana
    MONTANA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:440', // Montana State University-Bozeman
    MOREHEAD_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:444', // Morehead State University
    MORGAN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:446', // Morgan State University
    MURRAY_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:454', // Murray State University
    NAVY_NCAAF: 'unit-talk:ncaaf:ncaa:726', // U.S. Naval Academy
    NC_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:490', // North Carolina State University
    NEBRASKA_NCAAF: 'unit-talk:ncaaf:ncaa:463', // University of Nebraska-Lincoln
    NEVADA_NCAAF: 'unit-talk:ncaaf:ncaa:466', // University of Nevada, Reno
    NEW_HAMPSHIRE_NCAAF: 'unit-talk:ncaaf:ncaa:469', // University of New Hampshire
    NEW_MEXICO_NCAAF: 'unit-talk:ncaaf:ncaa:473', // University of New Mexico
    NEW_MEXICO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:472', // New Mexico State University
    NICHOLLS_NCAAF: 'unit-talk:ncaaf:ncaa:483', // Nicholls State University
    NORFOLK_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:485', // Norfolk State University
    NORTHERN_ARIZONA_NCAAF: 'unit-talk:ncaaf:ncaa:501', // Northern Arizona University
    NORTHERN_COLORADO_NCAAF: 'unit-talk:ncaaf:ncaa:502', // University of Northern Colorado
    NORTHERN_ILLINOIS_NCAAF: 'unit-talk:ncaaf:ncaa:503', // Northern Illinois University
    NORTHERN_IOWA_NCAAF: 'unit-talk:ncaaf:ncaa:504', // University of Northern Iowa
    NORTHWESTERN_NCAAF: 'unit-talk:ncaaf:ncaa:509', // Northwestern University
    NORTHWESTERN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:508', // Northwestern State University
    NORTH_ALABAMA_NCAAF: 'unit-talk:ncaaf:ncaa:487', // University of North Alabama
    NORTH_CAROLINA_AT_NCAAF: 'unit-talk:ncaaf:ncaa:488', // North Carolina A&T State University
    NORTH_CAROLINA_CENTRAL_NCAAF: 'unit-talk:ncaaf:ncaa:489', // North Carolina Central University
    NORTH_CAROLINA_NCAAF: 'unit-talk:ncaaf:ncaa:457', // University of North Carolina, Chapel Hill
    NORTH_DAKOTA_NCAAF: 'unit-talk:ncaaf:ncaa:494', // University of North Dakota
    NORTH_DAKOTA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:493', // North Dakota State University
    NORTH_TEXAS_NCAAF: 'unit-talk:ncaaf:ncaa:497', // University of North Texas
    NOTRE_DAME_NCAAF: 'unit-talk:ncaaf:ncaa:513', // University of Notre Dame
    OHIO_NCAAF: 'unit-talk:ncaaf:ncaa:519', // Ohio University
    OHIO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:518', // The Ohio State University
    OKLAHOMA_NCAAF: 'unit-talk:ncaaf:ncaa:522', // University of Oklahoma
    OKLAHOMA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:521', // Oklahoma State University
    OLD_DOMINION_NCAAF: 'unit-talk:ncaaf:ncaa:523', // Old Dominion University
    OLE_MISS_NCAAF: 'unit-talk:ncaaf:ncaa:433', // University of Mississippi
    OREGON_NCAAF: 'unit-talk:ncaaf:ncaa:529', // University of Oregon
    OREGON_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:528', // Oregon State University
    PENNSYLVANIA_NCAAF: 'unit-talk:ncaaf:ncaa:540', // University of Pennsylvania
    PENN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:539', // Pennsylvania State University
    PITTSBURGH_NCAAF: 'unit-talk:ncaaf:ncaa:545', // University of Pittsburgh
    PORTLAND_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:550', // Portland State University
    PRAIRIE_VIEW_AM_NCAAF: 'unit-talk:ncaaf:ncaa:553', // Prairie View A&M University
    PRESBYTERIAN_NCAAF: 'unit-talk:ncaaf:ncaa:1320', // Presbyterian College
    PRINCETON_NCAAF: 'unit-talk:ncaaf:ncaa:554', // Princeton University
    PURDUE_NCAAF: 'unit-talk:ncaaf:ncaa:559', // Purdue University
    RHODE_ISLAND_NCAAF: 'unit-talk:ncaaf:ncaa:572', // University of Rhode Island
    RICE_NCAAF: 'unit-talk:ncaaf:ncaa:574', // Rice University
    RICHMOND_NCAAF: 'unit-talk:ncaaf:ncaa:575', // University of Richmond
    ROBERT_MORRIS_NCAAF: 'unit-talk:ncaaf:ncaa:579', // Robert Morris University
    RUTGERS_NCAAF: 'unit-talk:ncaaf:ncaa:587', // Rutgers, The State University of New Jersey, New Brunswick
    SACRAMENTO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:102', // California State University, Sacramento
    SACRED_HEART_NCAAF: 'unit-talk:ncaaf:ncaa:590', // Sacred Heart University
    SAMFORD_NCAAF: 'unit-talk:ncaaf:ncaa:625', // Samford University
    SAM_HOUSTON_NCAAF: 'unit-talk:ncaaf:ncaa:624', // Sam Houston State University
    SAN_DIEGO_NCAAF: 'unit-talk:ncaaf:ncaa:627', // University of San Diego
    SAN_DIEGO_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:626', // San Diego State University
    SAN_JOSE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:630', // San Jose State University
    SE_LOUISIANA_NCAAF: 'unit-talk:ncaaf:ncaa:655', // Southeastern Louisiana University
    SMU_NCAAF: 'unit-talk:ncaaf:ncaa:663', // Southern Methodist University
    SOUTHEAST_MISSOURI_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:654', // Southeast Missouri State University
    SOUTHERN_ILLINOIS_NCAAF: 'unit-talk:ncaaf:ncaa:659', // Southern Illinois University at Carbondale
    SOUTHERN_MISS_NCAAF: 'unit-talk:ncaaf:ncaa:664', // The University of Southern Mississippi
    SOUTHERN_NCAAF: 'unit-talk:ncaaf:ncaa:665', // Southern University, Baton Rouge
    SOUTHERN_UTAH_NCAAF: 'unit-talk:ncaaf:ncaa:667', // Southern Utah University
    SOUTH_ALABAMA_NCAAF: 'unit-talk:ncaaf:ncaa:646', // University of South Alabama
    SOUTH_CAROLINA_NCAAF: 'unit-talk:ncaaf:ncaa:648', // University of South Carolina, Columbia
    SOUTH_CAROLINA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:647', // South Carolina State University
    SOUTH_DAKOTA_NCAAF: 'unit-talk:ncaaf:ncaa:650', // University of South Dakota
    SOUTH_DAKOTA_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:649', // South Dakota State University
    SOUTH_FLORIDA_NCAAF: 'unit-talk:ncaaf:ncaa:651', // University of South Florida
    STANFORD_NCAAF: 'unit-talk:ncaaf:ncaa:674', // Stanford University
    STEPHEN_F_AUSTIN_NCAAF: 'unit-talk:ncaaf:ncaa:676', // Stephen F. Austin State University
    STETSON_NCAAF: 'unit-talk:ncaaf:ncaa:678', // Stetson University
    STONEHILL_NCAAF: 'unit-talk:ncaaf:ncaa:682', // Stonehill College
    STONY_BROOK_NCAAF: 'unit-talk:ncaaf:ncaa:683', // Stony Brook University
    ST_THOMASMINNESOTA_NCAAF: 'unit-talk:ncaaf:ncaa:620', // University of St. Thomas (Minnesota)
    SYRACUSE_NCAAF: 'unit-talk:ncaaf:ncaa:688', // Syracuse University
    TARLETON_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:1395', // Tarleton State University
    TCU_NCAAF: 'unit-talk:ncaaf:ncaa:698', // Texas Christian University
    TEMPLE_NCAAF: 'unit-talk:ncaaf:ncaa:690', // Temple University
    TENNESSEE_MARTIN_NCAAF: 'unit-talk:ncaaf:ncaa:695', // University of Tennessee at Martin
    TENNESSEE_NCAAF: 'unit-talk:ncaaf:ncaa:694', // University of Tennessee, Knoxville
    TENNESSEE_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:691', // Tennessee State University
    TENNESSEE_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:692', // Tennessee Technological University
    TEXAS_AMCOMMERCE_NCAAF: 'unit-talk:ncaaf:ncaa:199', // East Texas A&M University
    TEXAS_AM_NCAAF: 'unit-talk:ncaaf:ncaa:697', // Texas A&M University, College Station
    TEXAS_NCAAF: 'unit-talk:ncaaf:ncaa:703', // University of Texas at Austin
    TEXAS_RIO_GRANDE_NCAAF: 'unit-talk:ncaaf:ncaa:536', // The University of Texas Rio Grande Valley
    TEXAS_SOUTHERN_NCAAF: 'unit-talk:ncaaf:ncaa:699', // Texas Southern University
    TEXAS_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:670', // Texas State University
    TEXAS_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:700', // Texas Tech University
    THE_CITADEL_NCAAF: 'unit-talk:ncaaf:ncaa:141', // The Citadel
    TOLEDO_NCAAF: 'unit-talk:ncaaf:ncaa:709', // University of Toledo
    TOWSON_NCAAF: 'unit-talk:ncaaf:ncaa:711', // Towson University
    TROY_NCAAF: 'unit-talk:ncaaf:ncaa:716', // Troy University
    TULANE_NCAAF: 'unit-talk:ncaaf:ncaa:718', // Tulane University
    TULSA_NCAAF: 'unit-talk:ncaaf:ncaa:719', // The University of Tulsa
    UAB_NCAAF: 'unit-talk:ncaaf:ncaa:9', // University of Alabama at Birmingham
    UALBANY_NCAAF: 'unit-talk:ncaaf:ncaa:14', // University at Albany
    UCF_NCAAF: 'unit-talk:ncaaf:ncaa:128', // University of Central Florida
    UCLA_NCAAF: 'unit-talk:ncaaf:ncaa:110', // University of California, Los Angeles
    UCONN_NCAAF: 'unit-talk:ncaaf:ncaa:164', // University of Connecticut
    UC_DAVIS_NCAAF: 'unit-talk:ncaaf:ncaa:108', // University of California, Davis
    UL_MONROE_NCAAF: 'unit-talk:ncaaf:ncaa:498', // University of Louisiana Monroe
    UMASS_NCAAF: 'unit-talk:ncaaf:ncaa:400', // University of Massachusetts, Amherst
    UNLV_NCAAF: 'unit-talk:ncaaf:ncaa:465', // University of Nevada, Las Vegas
    USC_NCAAF: 'unit-talk:ncaaf:ncaa:657', // University of Southern California
    UTAH_NCAAF: 'unit-talk:ncaaf:ncaa:732', // University of Utah
    UTAH_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:731', // Utah State University
    UTAH_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:30095', // Utah Tech University
    UTEP_NCAAF: 'unit-talk:ncaaf:ncaa:704', // University of Texas at El Paso
    UTSA_NCAAF: 'unit-talk:ncaaf:ncaa:706', // University of Texas at San Antonio
    VALPARAISO_NCAAF: 'unit-talk:ncaaf:ncaa:735', // Valparaiso University
    VANDERBILT_NCAAF: 'unit-talk:ncaaf:ncaa:736', // Vanderbilt University
    VILLANOVA_NCAAF: 'unit-talk:ncaaf:ncaa:739', // Villanova University
    VIRGINIA_NCAAF: 'unit-talk:ncaaf:ncaa:746', // University of Virginia
    VIRGINIA_TECH_NCAAF: 'unit-talk:ncaaf:ncaa:742', // Virginia Polytechnic Institute and State University
    VMI_NCAAF: 'unit-talk:ncaaf:ncaa:741', // Virginia Military Institute
    WAGNER_NCAAF: 'unit-talk:ncaaf:ncaa:748', // Wagner College
    WAKE_FOREST_NCAAF: 'unit-talk:ncaaf:ncaa:749', // Wake Forest University
    WASHINGTON_NCAAF: 'unit-talk:ncaaf:ncaa:756', // University of Washington
    WASHINGTON_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:754', // Washington State University
    WEBER_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:758', // Weber State University
    WESTERN_CAROLINA_NCAAF: 'unit-talk:ncaaf:ncaa:769', // Western Carolina University
    WESTERN_ILLINOIS_NCAAF: 'unit-talk:ncaaf:ncaa:771', // Western Illinois University
    WESTERN_KENTUCKY_NCAAF: 'unit-talk:ncaaf:ncaa:772', // Western Kentucky University
    WESTERN_MICHIGAN_NCAAF: 'unit-talk:ncaaf:ncaa:774', // Western Michigan University
    WEST_VIRGINIA_NCAAF: 'unit-talk:ncaaf:ncaa:768', // West Virginia University
    WILLIAM_MARY_NCAAF: 'unit-talk:ncaaf:ncaa:786', // William & Mary
    WISCONSIN_NCAAF: 'unit-talk:ncaaf:ncaa:796', // University of Wisconsin-Madison
    WOFFORD_NCAAF: 'unit-talk:ncaaf:ncaa:2915', // Wofford College
    WYOMING_NCAAF: 'unit-talk:ncaaf:ncaa:811', // University of Wyoming
    YALE_NCAAF: 'unit-talk:ncaaf:ncaa:813', // Yale University
    YOUNGSTOWN_STATE_NCAAF: 'unit-talk:ncaaf:ncaa:817', // Youngstown State University
  },
  NCAAB: {},
};

/**
 * The event with SGO's team ids replaced by our catalog's, so everything after it compares
 * one kind of id. An id with no match stays as sent, and is then reported as unmatched.
 */
export function withCatalogTeamIds(
  event: SGOResolvedEvent,
  teamIds: SgoTeamIds = SGO_TEAM_IDS,
): SGOResolvedEvent {
  const byFeedId = new Map(Object.entries(teamIds[event.leagueKey?.toUpperCase() ?? ''] ?? {}));
  if (byFeedId.size === 0) return event;
  const translate = <T extends { teamId: string | null }>(entry: T): T => {
    const catalogId = entry.teamId ? byFeedId.get(entry.teamId.trim()) : undefined;
    return catalogId ? { ...entry, teamId: catalogId } : entry;
  };
  return {
    ...event,
    teams: {
      home: event.teams.home && translate(event.teams.home),
      away: event.teams.away && translate(event.teams.away),
    },
    players: event.players.map(translate),
  };
}
