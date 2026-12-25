import type { SGOResolvedEvent } from './sgo-fetcher.js';

/** For each feed league, SGO's team id to our team's `participants.external_id`. */
export type SgoTeamIds = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * WNBA and college teams were added to the catalog with our own ids. Each line here is a
 * reviewed match, never a guess from a name: a wrong one credits results to the wrong team.
 * WNBA and NCAAF ids were read from SGO's `/teams` on 2026-12-25. SGO listed no football team
 * for Chicago State, New Haven, West Florida, West Georgia.
 * NCAAB lists all 365 Division I schools. SGO also has `SAINT_THOMAS_NCAAB` for St. Thomas
 * (Minnesota); it is left out, so a game under it is reported, not linked. (WORK-2026122592,
 * WORK-2026122594)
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
  NCAAB: {
    ABILENE_CHRISTIAN_NCAAB: 'unit-talk:ncaab:ncaa:2', // Abilene Christian University
    AIR_FORCE_NCAAB: 'unit-talk:ncaab:ncaa:721', // U.S. Air Force Academy
    AKRON_NCAAB: 'unit-talk:ncaab:ncaa:5', // University of Akron
    ALABAMA_NCAAB: 'unit-talk:ncaab:ncaa:8', // University of Alabama
    ALABAMA_AM_NCAAB: 'unit-talk:ncaab:ncaa:6', // Alabama A&M University
    ALABAMA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:7', // Alabama State University
    ALBANY_NCAAB: 'unit-talk:ncaab:ncaa:14', // University at Albany
    ALCORN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:17', // Alcorn State University
    AMERICAN_UNIVERSITY_NCAAB: 'unit-talk:ncaab:ncaa:23', // American University
    APPALACHIAN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:27', // Appalachian State University
    ARIZONA_NCAAB: 'unit-talk:ncaab:ncaa:29', // University of Arizona
    ARIZONA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:28', // Arizona State University
    ARKANSAS_NCAAB: 'unit-talk:ncaab:ncaa:31', // University of Arkansas, Fayetteville
    ARKANSASPINE_BLUFF_NCAAB: 'unit-talk:ncaab:ncaa:2678', // University of Arkansas, Pine Bluff
    ARKANSAS_LITTLE_ROCK_NCAAB: 'unit-talk:ncaab:ncaa:32', // University of Arkansas at Little Rock
    ARKANSAS_STATE_NCAAB: 'unit-talk:ncaab:ncaa:30', // Arkansas State University
    ARMY_NCAAB: 'unit-talk:ncaab:ncaa:725', // U.S. Military Academy
    AUBURN_NCAAB: 'unit-talk:ncaab:ncaa:37', // Auburn University
    AUSTIN_PEAY_NCAAB: 'unit-talk:ncaab:ncaa:43', // Austin Peay State University
    BALL_STATE_NCAAB: 'unit-talk:ncaab:ncaa:47', // Ball State University
    BAYLOR_NCAAB: 'unit-talk:ncaab:ncaa:51', // Baylor University
    BELLARMINE_NCAAB: 'unit-talk:ncaab:ncaa:52', // Bellarmine University
    BELMONT_NCAAB: 'unit-talk:ncaab:ncaa:14927', // Belmont University
    BETHUNECOOKMAN_NCAAB: 'unit-talk:ncaab:ncaa:61', // Bethune-Cookman University
    BINGHAMTON_NCAAB: 'unit-talk:ncaab:ncaa:62', // Binghamton University
    BOISE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:66', // Boise State University
    BOSTON_COLLEGE_NCAAB: 'unit-talk:ncaab:ncaa:67', // Boston College
    BOSTON_UNIVERSITY_NCAAB: 'unit-talk:ncaab:ncaa:68', // Boston University
    BOWLING_GREEN_NCAAB: 'unit-talk:ncaab:ncaa:71', // Bowling Green State University
    BRADLEY_NCAAB: 'unit-talk:ncaab:ncaa:72', // Bradley University
    BRIGHAM_YOUNG_NCAAB: 'unit-talk:ncaab:ncaa:77', // Brigham Young University
    BROWN_NCAAB: 'unit-talk:ncaab:ncaa:80', // Brown University
    BRYANT_UNIVERSITY_NCAAB: 'unit-talk:ncaab:ncaa:81', // Bryant University
    BUCKNELL_NCAAB: 'unit-talk:ncaab:ncaa:83', // Bucknell University
    BUFFALO_NCAAB: 'unit-talk:ncaab:ncaa:86', // University at Buffalo, the State University of New York
    BUTLER_NCAAB: 'unit-talk:ncaab:ncaa:87', // Butler University
    CALIFORNIA_NCAAB: 'unit-talk:ncaab:ncaa:107', // University of California, Berkeley
    CALIFORNIA_BAPTIST_NCAAB: 'unit-talk:ncaab:ncaa:30135', // California Baptist University
    CAL_POLY_NCAAB: 'unit-talk:ncaab:ncaa:90', // California Polytechnic State University
    CAL_STATE_BAKERSFIELD_NCAAB: 'unit-talk:ncaab:ncaa:94', // California State University, Bakersfield
    CAL_STATE_FULLERTON_TITANS_NCAAB: 'unit-talk:ncaab:ncaa:97', // California State University, Fullerton
    CAL_STATE_NORTHRIDGE_NCAAB: 'unit-talk:ncaab:ncaa:101', // California State University, Northridge
    CAMPBELL_NCAAB: 'unit-talk:ncaab:ncaa:115', // Campbell University
    CANISIUS_NCAAB: 'unit-talk:ncaab:ncaa:116', // Canisius University
    CENTRAL_ARKANSAS_NCAAB: 'unit-talk:ncaab:ncaa:1004', // University of Central Arkansas
    CENTRAL_CONNECTICUT_STATE_NCAAB: 'unit-talk:ncaab:ncaa:127', // Central Connecticut State University
    CENTRAL_MICHIGAN_NCAAB: 'unit-talk:ncaab:ncaa:129', // Central Michigan University
    CHARLESTON_NCAAB: 'unit-talk:ncaab:ncaa:1014', // College of Charleston (South Carolina)
    CHARLESTON_SOUTHERN_NCAAB: 'unit-talk:ncaab:ncaa:48', // Charleston Southern University
    CHARLOTTE_NCAAB: 'unit-talk:ncaab:ncaa:458', // The University of North Carolina at Charlotte
    CHATTANOOGA_NCAAB: 'unit-talk:ncaab:ncaa:693', // University of Tennessee at Chattanooga
    CHICAGO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:136', // Chicago State University
    CINCINNATI_NCAAB: 'unit-talk:ncaab:ncaa:140', // University of Cincinnati
    CITADEL_NCAAB: 'unit-talk:ncaab:ncaa:141', // The Citadel
    CLEMSON_NCAAB: 'unit-talk:ncaab:ncaa:147', // Clemson University
    CLEVELAND_STATE_NCAAB: 'unit-talk:ncaab:ncaa:148', // Cleveland State University
    COASTAL_CAROLINA_NCAAB: 'unit-talk:ncaab:ncaa:149', // Coastal Carolina University
    COLGATE_NCAAB: 'unit-talk:ncaab:ncaa:153', // Colgate University
    COLORADO_NCAAB: 'unit-talk:ncaab:ncaa:157', // University of Colorado Boulder
    COLORADO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:156', // Colorado State University
    COLUMBIA_NCAAB: 'unit-talk:ncaab:ncaa:158', // Columbia University-Barnard College
    COPPIN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:165', // Coppin State University
    CORNELL_NCAAB: 'unit-talk:ncaab:ncaa:167', // Cornell University
    CREIGHTON_NCAAB: 'unit-talk:ncaab:ncaa:169', // Creighton University
    DARTMOUTH_NCAAB: 'unit-talk:ncaab:ncaa:172', // Dartmouth College
    DAVIDSON_NCAAB: 'unit-talk:ncaab:ncaa:173', // Davidson College
    DAYTON_NCAAB: 'unit-talk:ncaab:ncaa:175', // University of Dayton
    DELAWARE_NCAAB: 'unit-talk:ncaab:ncaa:180', // University of Delaware
    DELAWARE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:178', // Delaware State University
    DENVER_NCAAB: 'unit-talk:ncaab:ncaa:183', // University of Denver
    DEPAUL_NCAAB: 'unit-talk:ncaab:ncaa:176', // DePaul University
    DETROIT_NCAAB: 'unit-talk:ncaab:ncaa:184', // University of Detroit Mercy
    DRAKE_NCAAB: 'unit-talk:ncaab:ncaa:189', // Drake University
    DREXEL_NCAAB: 'unit-talk:ncaab:ncaa:191', // Drexel University
    DUKE_NCAAB: 'unit-talk:ncaab:ncaa:193', // Duke University
    DUQUESNE_NCAAB: 'unit-talk:ncaab:ncaa:194', // Duquesne University
    EASTERN_ILLINOIS_NCAAB: 'unit-talk:ncaab:ncaa:201', // Eastern Illinois University
    EASTERN_KENTUCKY_NCAAB: 'unit-talk:ncaab:ncaa:202', // Eastern Kentucky University
    EASTERN_MICHIGAN_NCAAB: 'unit-talk:ncaab:ncaa:204', // Eastern Michigan University
    EASTERN_WASHINGTON_NCAAB: 'unit-talk:ncaab:ncaa:207', // Eastern Washington University
    EAST_CAROLINA_NCAAB: 'unit-talk:ncaab:ncaa:196', // East Carolina University
    EAST_TENNESSEE_NCAAB: 'unit-talk:ncaab:ncaa:198', // East Tennessee State University
    ELON_NCAAB: 'unit-talk:ncaab:ncaa:1068', // Elon University
    EVANSVILLE_NCAAB: 'unit-talk:ncaab:ncaa:219', // University of Evansville
    FAIRFIELD_NCAAB: 'unit-talk:ncaab:ncaa:220', // Fairfield University
    FAIRLEIGH_DICKINSON_NCAAB: 'unit-talk:ncaab:ncaa:222', // Fairleigh Dickinson University, Metropolitan Campus
    FLORIDA_NCAAB: 'unit-talk:ncaab:ncaa:235', // University of Florida
    FLORIDA_AM_NCAAB: 'unit-talk:ncaab:ncaa:228', // Florida A&M University
    FLORIDA_ATLANTIC_NCAAB: 'unit-talk:ncaab:ncaa:229', // Florida Atlantic University
    FLORIDA_GULF_COAST_NCAAB: 'unit-talk:ncaab:ncaa:28755', // Florida Gulf Coast University
    FLORIDA_INTERNATIONAL_NCAAB: 'unit-talk:ncaab:ncaa:231', // Florida International University
    FLORIDA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:234', // Florida State University
    FORDHAM_NCAAB: 'unit-talk:ncaab:ncaa:236', // Fordham University
    FRESNO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:96', // California State University, Fresno
    FURMAN_NCAAB: 'unit-talk:ncaab:ncaa:244', // Furman University
    GARDNER_WEBB_RUNNIN_BULLDOGS_NCAAB: 'unit-talk:ncaab:ncaa:1092', // Gardner-Webb University
    GEORGETOWN_NCAAB: 'unit-talk:ncaab:ncaa:251', // Georgetown University
    GEORGE_MASON_NCAAB: 'unit-talk:ncaab:ncaa:248', // George Mason University
    GEORGE_WASHINGTON_NCAAB: 'unit-talk:ncaab:ncaa:249', // George Washington University
    GEORGIA_NCAAB: 'unit-talk:ncaab:ncaa:257', // University of Georgia
    GEORGIA_SOUTHERN_NCAAB: 'unit-talk:ncaab:ncaa:253', // Georgia Southern University
    GEORGIA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:254', // Georgia State University
    GEORGIA_TECH_NCAAB: 'unit-talk:ncaab:ncaa:255', // Georgia Institute of Technology
    GONZAGA_NCAAB: 'unit-talk:ncaab:ncaa:260', // Gonzaga University
    GRAMBLING_ST_NCAAB: 'unit-talk:ncaab:ncaa:261', // Grambling State University
    GRAND_CANYON_NCAAB: 'unit-talk:ncaab:ncaa:1104', // Grand Canyon University
    GREEN_BAY_NCAAB: 'unit-talk:ncaab:ncaa:794', // University of Wisconsin-Green Bay
    HAMPTON_NCAAB: 'unit-talk:ncaab:ncaa:270', // Hampton University
    HARVARD_NCAAB: 'unit-talk:ncaab:ncaa:275', // Harvard University
    HAWAII_NCAAB: 'unit-talk:ncaab:ncaa:277', // University of Hawaii, Manoa
    HIGH_POINT_NCAAB: 'unit-talk:ncaab:ncaa:19651', // High Point University
    HOFSTRA_NCAAB: 'unit-talk:ncaab:ncaa:283', // Hofstra University
    HOLY_CROSS_NCAAB: 'unit-talk:ncaab:ncaa:285', // College of the Holy Cross
    HOUSTON_NCAAB: 'unit-talk:ncaab:ncaa:288', // University of Houston
    HOUSTON_CHRISTIAN_NCAAB: 'unit-talk:ncaab:ncaa:287', // Houston Christian University
    HOWARD_NCAAB: 'unit-talk:ncaab:ncaa:290', // Howard University
    IDAHO_NCAAB: 'unit-talk:ncaab:ncaa:295', // University of Idaho
    IDAHO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:294', // Idaho State University
    ILLINOIS_NCAAB: 'unit-talk:ncaab:ncaa:301', // University of Illinois Urbana-Champaign
    ILLINOIS_STATE_NCAAB: 'unit-talk:ncaab:ncaa:299', // Illinois State University
    INCARNATE_WORD_NCAAB: 'unit-talk:ncaab:ncaa:2743', // University of the Incarnate Word
    INDIANA_NCAAB: 'unit-talk:ncaab:ncaa:306', // Indiana University, Bloomington
    INDIANA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:305', // Indiana State University
    IONA_NCAAB: 'unit-talk:ncaab:ncaa:310', // Iona University
    IOWA_NCAAB: 'unit-talk:ncaab:ncaa:312', // University of Iowa
    IOWA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:311', // Iowa State University
    IPFW_NCAAB: 'unit-talk:ncaab:ncaa:308', // Purdue University Fort Wayne
    IUPUI_NCAAB: 'unit-talk:ncaab:ncaa:2699', // Indiana University Indianapolis
    JACKSONVILLE_NCAAB: 'unit-talk:ncaab:ncaa:316', // Jacksonville University
    JACKSONVILLE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:315', // Jacksonville State University
    JACKSON_STATE_NCAAB: 'unit-talk:ncaab:ncaa:314', // Jackson State University
    JAMES_MADISON_NCAAB: 'unit-talk:ncaab:ncaa:317', // James Madison University
    KANSAS_NCAAB: 'unit-talk:ncaab:ncaa:328', // University of Kansas
    KANSAS_STATE_NCAAB: 'unit-talk:ncaab:ncaa:327', // Kansas State University
    KENNESAW_STATE_NCAAB: 'unit-talk:ncaab:ncaa:1157', // Kennesaw State University
    KENTUCKY_NCAAB: 'unit-talk:ncaab:ncaa:334', // University of Kentucky
    KENT_STATE_NCAAB: 'unit-talk:ncaab:ncaa:331', // Kent State University
    LAFAYETTE_NCAAB: 'unit-talk:ncaab:ncaa:342', // Lafayette College
    LAMAR_NCAAB: 'unit-talk:ncaab:ncaa:346', // Lamar University
    LA_SALLE_NCAAB: 'unit-talk:ncaab:ncaa:340', // La Salle University
    LEHIGH_NCAAB: 'unit-talk:ncaab:ncaa:352', // Lehigh University
    LE_MOYNE_NCAAB: 'unit-talk:ncaab:ncaa:349', // Le Moyne College
    LIBERTY_NCAAB: 'unit-talk:ncaab:ncaa:355', // Liberty University
    LINDENWOOD_NCAAB: 'unit-talk:ncaab:ncaa:30136', // Lindenwood University
    LIPSCOMB_NCAAB: 'unit-talk:ncaab:ncaa:28600', // Lipscomb University
    LIU_SHARKS_NCAAB: 'unit-talk:ncaab:ncaa:361', // Long Island University
    LONGWOOD_NCAAB: 'unit-talk:ncaab:ncaa:363', // Longwood University
    LONG_BEACH_STATE_NCAAB: 'unit-talk:ncaab:ncaa:99', // Long Beach State University
    LOUISIANA_LAFAYETTE_NCAAB: 'unit-talk:ncaab:ncaa:671', // University of Louisiana at Lafayette
    LOUISIANA_MONROE_NCAAB: 'unit-talk:ncaab:ncaa:498', // University of Louisiana Monroe
    LOUISIANA_TECH_NCAAB: 'unit-talk:ncaab:ncaa:366', // Louisiana Tech University
    LOUISVILLE_NCAAB: 'unit-talk:ncaab:ncaa:367', // University of Louisville
    LOYOLA_CHICAGO_NCAAB: 'unit-talk:ncaab:ncaa:371', // Loyola University Chicago
    LOYOLA_MARYLAND_NCAAB: 'unit-talk:ncaab:ncaa:369', // Loyola University Maryland
    LOYOLA_MARYMOUNT_NCAAB: 'unit-talk:ncaab:ncaa:370', // Loyola Marymount University
    LSU_NCAAB: 'unit-talk:ncaab:ncaa:365', // Louisiana State University
    MAINE_BLACK_BEARS_NCAAB: 'unit-talk:ncaab:ncaa:380', // University of Maine
    MANHATTAN_NCAAB: 'unit-talk:ncaab:ncaa:381', // Manhattan University
    MARIST_NCAAB: 'unit-talk:ncaab:ncaa:386', // Marist University
    MARQUETTE_NCAAB: 'unit-talk:ncaab:ncaa:387', // Marquette University
    MARSHALL_NCAAB: 'unit-talk:ncaab:ncaa:388', // Marshall University
    MARYLAND_NCAAB: 'unit-talk:ncaab:ncaa:392', // University of Maryland, College Park
    MCNEESE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:402', // McNeese State University
    MD_EASTERN_SHORE_NCAAB: 'unit-talk:ncaab:ncaa:393', // University of Maryland Eastern Shore
    MEMPHIS_NCAAB: 'unit-talk:ncaab:ncaa:404', // University of Memphis
    MERCER_NCAAB: 'unit-talk:ncaab:ncaa:406', // Mercer University
    MERCYHURST_LAKERS_NCAAB: 'unit-talk:ncaab:ncaa:408', // Mercyhurst University
    MERRIMACK_WARRIORS_NCAAB: 'unit-talk:ncaab:ncaa:410', // Merrimack College
    MIAMI_FL_NCAAB: 'unit-talk:ncaab:ncaa:415', // University of Miami (Florida)
    MIAMI_OHIO_NCAAB: 'unit-talk:ncaab:ncaa:414', // Miami University (Ohio)
    MICHIGAN_NCAAB: 'unit-talk:ncaab:ncaa:418', // University of Michigan
    MICHIGAN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:416', // Michigan State University
    MIDDLE_TENNESSEE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:419', // Middle Tennessee State University
    MINNESOTA_NCAAB: 'unit-talk:ncaab:ncaa:428', // University of Minnesota, Twin Cities
    MISSISSIPPI_STATE_NCAAB: 'unit-talk:ncaab:ncaa:430', // Mississippi State University
    MISSISSIPPI_VALLEY_NCAAB: 'unit-talk:ncaab:ncaa:432', // Mississippi Valley State University
    MISSOURI_NCAAB: 'unit-talk:ncaab:ncaa:434', // University of Missouri, Columbia
    MISSOURI_STATE_NCAAB: 'unit-talk:ncaab:ncaa:669', // Missouri State University
    MONMOUTH_NCAAB: 'unit-talk:ncaab:ncaa:439', // Monmouth University
    MONTANA_NCAAB: 'unit-talk:ncaab:ncaa:441', // University of Montana
    MONTANA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:440', // Montana State University-Bozeman
    MOREHEAD_STATE_NCAAB: 'unit-talk:ncaab:ncaa:444', // Morehead State University
    MORGAN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:446', // Morgan State University
    MOUNT_ST_MARYS_NCAAB: 'unit-talk:ncaab:ncaa:450', // Mount St. Mary's University
    MURRAY_STATE_NCAAB: 'unit-talk:ncaab:ncaa:454', // Murray State University
    NAVY_NCAAB: 'unit-talk:ncaab:ncaa:726', // U.S. Naval Academy
    NC_CENTRAL_NCAAB: 'unit-talk:ncaab:ncaa:489', // North Carolina Central University
    NC_STATE_NCAAB: 'unit-talk:ncaab:ncaa:490', // North Carolina State University
    NEBRASKA_NCAAB: 'unit-talk:ncaab:ncaa:463', // University of Nebraska-Lincoln
    NEVADA_NCAAB: 'unit-talk:ncaab:ncaa:466', // University of Nevada, Reno
    NEW_HAMPSHIRE_NCAAB: 'unit-talk:ncaab:ncaa:469', // University of New Hampshire
    NEW_HAVEN_CHARGERS_NCAAB: 'unit-talk:ncaab:ncaa:470', // University of New Haven
    NEW_MEXICO_NCAAB: 'unit-talk:ncaab:ncaa:473', // University of New Mexico
    NEW_MEXICO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:472', // New Mexico State University
    NEW_ORLEANS_NCAAB: 'unit-talk:ncaab:ncaa:474', // LSU New Orleans
    NIAGARA_NCAAB: 'unit-talk:ncaab:ncaa:482', // Niagara University
    NICHOLLS_STATE_NCAAB: 'unit-talk:ncaab:ncaa:483', // Nicholls State University
    NJIT_NCAAB: 'unit-talk:ncaab:ncaa:471', // New Jersey Institute of Technology
    NORFOLK_STATE_NCAAB: 'unit-talk:ncaab:ncaa:485', // Norfolk State University
    NORTHEASTERN_NCAAB: 'unit-talk:ncaab:ncaa:500', // Northeastern University
    NORTHERN_ARIZONA_NCAAB: 'unit-talk:ncaab:ncaa:501', // Northern Arizona University
    NORTHERN_COLORADO_NCAAB: 'unit-talk:ncaab:ncaa:502', // University of Northern Colorado
    NORTHERN_ILLINOIS_NCAAB: 'unit-talk:ncaab:ncaa:503', // Northern Illinois University
    NORTHERN_IOWA_NCAAB: 'unit-talk:ncaab:ncaa:504', // University of Northern Iowa
    NORTHERN_KENTUCKY_NCAAB: 'unit-talk:ncaab:ncaa:505', // Northern Kentucky University
    NORTHWESTERN_NCAAB: 'unit-talk:ncaab:ncaa:509', // Northwestern University
    NORTHWESTERN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:508', // Northwestern State University
    NORTH_ALABAMA_NCAAB: 'unit-talk:ncaab:ncaa:487', // University of North Alabama
    NORTH_CAROLINA_NCAAB: 'unit-talk:ncaab:ncaa:457', // University of North Carolina, Chapel Hill
    NORTH_DAKOTA_NCAAB: 'unit-talk:ncaab:ncaa:494', // University of North Dakota
    NORTH_DAKOTA_ST_NCAAB: 'unit-talk:ncaab:ncaa:493', // North Dakota State University
    NORTH_FLORIDA_NCAAB: 'unit-talk:ncaab:ncaa:2711', // University of North Florida
    NORTH_TEXAS_NCAAB: 'unit-talk:ncaab:ncaa:497', // University of North Texas
    NOTRE_DAME_NCAAB: 'unit-talk:ncaab:ncaa:513', // University of Notre Dame
    OAKLAND_NCAAB: 'unit-talk:ncaab:ncaa:514', // Oakland University
    OHIO_NCAAB: 'unit-talk:ncaab:ncaa:519', // Ohio University
    OHIO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:518', // The Ohio State University
    OKLAHOMA_NCAAB: 'unit-talk:ncaab:ncaa:522', // University of Oklahoma
    OKLAHOMA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:521', // Oklahoma State University
    OLD_DOMINION_NCAAB: 'unit-talk:ncaab:ncaa:523', // Old Dominion University
    OLE_MISS_NCAAB: 'unit-talk:ncaab:ncaa:433', // University of Mississippi
    OMAHA_NCAAB: 'unit-talk:ncaab:ncaa:464', // University of Nebraska at Omaha
    ORAL_ROBERTS_NCAAB: 'unit-talk:ncaab:ncaa:527', // Oral Roberts University
    OREGON_NCAAB: 'unit-talk:ncaab:ncaa:529', // University of Oregon
    OREGON_STATE_NCAAB: 'unit-talk:ncaab:ncaa:528', // Oregon State University
    PACIFIC_NCAAB: 'unit-talk:ncaab:ncaa:534', // University of the Pacific
    PENN_NCAAB: 'unit-talk:ncaab:ncaa:540', // University of Pennsylvania
    PENN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:539', // Pennsylvania State University
    PEPPERDINE_NCAAB: 'unit-talk:ncaab:ncaa:541', // Pepperdine University
    PITTSBURGH_NCAAB: 'unit-talk:ncaab:ncaa:545', // University of Pittsburgh
    PORTLAND_NCAAB: 'unit-talk:ncaab:ncaa:551', // University of Portland
    PORTLAND_STATE_NCAAB: 'unit-talk:ncaab:ncaa:550', // Portland State University
    PRAIRIE_VIEW_AM_NCAAB: 'unit-talk:ncaab:ncaa:553', // Prairie View A&M University
    PRESBYTERIAN_NCAAB: 'unit-talk:ncaab:ncaa:1320', // Presbyterian College
    PRINCETON_NCAAB: 'unit-talk:ncaab:ncaa:554', // Princeton University
    PROVIDENCE_NCAAB: 'unit-talk:ncaab:ncaa:556', // Providence College
    PURDUE_NCAAB: 'unit-talk:ncaab:ncaa:559', // Purdue University
    QUEENS_ROYALS_NCAAB: 'unit-talk:ncaab:ncaa:11504', // Queens University of Charlotte
    QUINNIPIAC_NCAAB: 'unit-talk:ncaab:ncaa:562', // Quinnipiac University
    RADFORD_NCAAB: 'unit-talk:ncaab:ncaa:563', // Radford University
    RHODE_ISLAND_NCAAB: 'unit-talk:ncaab:ncaa:572', // University of Rhode Island
    RICE_NCAAB: 'unit-talk:ncaab:ncaa:574', // Rice University
    RICHMOND_NCAAB: 'unit-talk:ncaab:ncaa:575', // University of Richmond
    RIDER_NCAAB: 'unit-talk:ncaab:ncaa:576', // Rider University
    ROBERT_MORRIS_NCAAB: 'unit-talk:ncaab:ncaa:579', // Robert Morris University
    RUTGERS_NCAAB: 'unit-talk:ncaab:ncaa:587', // Rutgers, The State University of New Jersey, New Brunswick
    SACRAMENTO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:102', // California State University, Sacramento
    SACRED_HEART_NCAAB: 'unit-talk:ncaab:ncaa:590', // Sacred Heart University
    SAINT_JOSEPHS_NCAAB: 'unit-talk:ncaab:ncaa:606', // Saint Joseph's University
    SAINT_PETERS_NCAAB: 'unit-talk:ncaab:ncaa:617', // Saint Peter's University
    SAMFORD_NCAAB: 'unit-talk:ncaab:ncaa:625', // Samford University
    SAM_HOUSTON_ST_NCAAB: 'unit-talk:ncaab:ncaa:624', // Sam Houston State University
    SANTA_CLARA_NCAAB: 'unit-talk:ncaab:ncaa:631', // Santa Clara University
    SAN_DIEGO_STATE_NCAAB: 'unit-talk:ncaab:ncaa:626', // San Diego State University
    SAN_DIEGO_TOREROS_NCAAB: 'unit-talk:ncaab:ncaa:627', // University of San Diego
    SAN_FRANCISCO_NCAAB: 'unit-talk:ncaab:ncaa:629', // University of San Francisco
    SAN_JOSE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:630', // San Jose State University
    SEATTLE_NCAAB: 'unit-talk:ncaab:ncaa:1356', // Seattle University
    SETON_HALL_NCAAB: 'unit-talk:ncaab:ncaa:635', // Seton Hall University
    SE_LOUISIANA_NCAAB: 'unit-talk:ncaab:ncaa:655', // Southeastern Louisiana University
    SIENA_NCAAB: 'unit-talk:ncaab:ncaa:639', // Siena University
    SIU_EDWARDSVILLE_NCAAB: 'unit-talk:ncaab:ncaa:660', // Southern Illinois University Edwardsville
    SMU_NCAAB: 'unit-talk:ncaab:ncaa:663', // Southern Methodist University
    SOUTHEAST_MISSOURI_STATE_NCAAB: 'unit-talk:ncaab:ncaa:654', // Southeast Missouri State University
    SOUTHERN_ILLINOIS_NCAAB: 'unit-talk:ncaab:ncaa:659', // Southern Illinois University at Carbondale
    SOUTHERN_INDIANA_NCAAB: 'unit-talk:ncaab:ncaa:661', // University of Southern Indiana
    SOUTHERN_MISS_NCAAB: 'unit-talk:ncaab:ncaa:664', // The University of Southern Mississippi
    SOUTHERN_UNIV_NCAAB: 'unit-talk:ncaab:ncaa:665', // Southern University, Baton Rouge
    SOUTHERN_UTAH_NCAAB: 'unit-talk:ncaab:ncaa:667', // Southern Utah University
    SOUTH_ALABAMA_NCAAB: 'unit-talk:ncaab:ncaa:646', // University of South Alabama
    SOUTH_CAROLINA_NCAAB: 'unit-talk:ncaab:ncaa:648', // University of South Carolina, Columbia
    SOUTH_CAROLINA_STATE_BULLDOGS_NCAAB: 'unit-talk:ncaab:ncaa:647', // South Carolina State University
    SOUTH_DAKOTA_COYOTES_NCAAB: 'unit-talk:ncaab:ncaa:650', // University of South Dakota
    SOUTH_DAKOTA_ST_NCAAB: 'unit-talk:ncaab:ncaa:649', // South Dakota State University
    SOUTH_FLORIDA_NCAAB: 'unit-talk:ncaab:ncaa:651', // University of South Florida
    STANFORD_NCAAB: 'unit-talk:ncaab:ncaa:674', // Stanford University
    STEPHEN_F_AUSTIN_NCAAB: 'unit-talk:ncaab:ncaa:676', // Stephen F. Austin State University
    STETSON_NCAAB: 'unit-talk:ncaab:ncaa:678', // Stetson University
    STONEHILL_NCAAB: 'unit-talk:ncaab:ncaa:682', // Stonehill College
    STONY_BROOK_NCAAB: 'unit-talk:ncaab:ncaa:683', // Stony Brook University
    ST_BONAVENTURE_NCAAB: 'unit-talk:ncaab:ncaa:596', // St. Bonaventure University
    ST_JOHNS_NY_NCAAB: 'unit-talk:ncaab:ncaa:603', // St. John's University (New York)
    ST_LOUIS_NCAAB: 'unit-talk:ncaab:ncaa:609', // Saint Louis University
    ST_MARYS_CA_NCAAB: 'unit-talk:ncaab:ncaa:610', // Saint Mary's College of California
    ST_THOMAS_MINN_NCAAB: 'unit-talk:ncaab:ncaa:620', // University of St. Thomas (Minnesota)
    SYRACUSE_NCAAB: 'unit-talk:ncaab:ncaa:688', // Syracuse University
    TARLETON_NCAAB: 'unit-talk:ncaab:ncaa:1395', // Tarleton State University
    TCU_NCAAB: 'unit-talk:ncaab:ncaa:698', // Texas Christian University
    TEMPLE_NCAAB: 'unit-talk:ncaab:ncaa:690', // Temple University
    TENNESSEE_NCAAB: 'unit-talk:ncaab:ncaa:694', // University of Tennessee, Knoxville
    TENNESSEE_MARTIN_NCAAB: 'unit-talk:ncaab:ncaa:695', // University of Tennessee at Martin
    TENNESSEE_STATE_NCAAB: 'unit-talk:ncaab:ncaa:691', // Tennessee State University
    TENNESSEE_TECH_NCAAB: 'unit-talk:ncaab:ncaa:692', // Tennessee Technological University
    TEXAS_NCAAB: 'unit-talk:ncaab:ncaa:703', // University of Texas at Austin
    TEXAS_AM_NCAAB: 'unit-talk:ncaab:ncaa:697', // Texas A&M University, College Station
    TEXAS_AMCC_NCAAB: 'unit-talk:ncaab:ncaa:26172', // Texas A&M University-Corpus Christi
    TEXAS_ARLINGTON_NCAAB: 'unit-talk:ncaab:ncaa:702', // University of Texas at Arlington
    TEXAS_RIO_GRANDE_VALLEY_NCAAB: 'unit-talk:ncaab:ncaa:536', // The University of Texas Rio Grande Valley
    TEXAS_SOUTHERN_NCAAB: 'unit-talk:ncaab:ncaa:699', // Texas Southern University
    TEXAS_STATE_NCAAB: 'unit-talk:ncaab:ncaa:670', // Texas State University
    TEXAS_TECH_NCAAB: 'unit-talk:ncaab:ncaa:700', // Texas Tech University
    TOLEDO_NCAAB: 'unit-talk:ncaab:ncaa:709', // University of Toledo
    TOWSON_NCAAB: 'unit-talk:ncaab:ncaa:711', // Towson University
    TROY_NCAAB: 'unit-talk:ncaab:ncaa:716', // Troy University
    TULANE_NCAAB: 'unit-talk:ncaab:ncaa:718', // Tulane University
    TULSA_NCAAB: 'unit-talk:ncaab:ncaa:719', // The University of Tulsa
    TX_AM_COMMERCE_NCAAB: 'unit-talk:ncaab:ncaa:199', // East Texas A&M University
    UAB_NCAAB: 'unit-talk:ncaab:ncaa:9', // University of Alabama at Birmingham
    UCF_NCAAB: 'unit-talk:ncaab:ncaa:128', // University of Central Florida
    UCLA_NCAAB: 'unit-talk:ncaab:ncaa:110', // University of California, Los Angeles
    UCONN_NCAAB: 'unit-talk:ncaab:ncaa:164', // University of Connecticut
    UC_DAVIS_NCAAB: 'unit-talk:ncaab:ncaa:108', // University of California, Davis
    UC_IRVINE_NCAAB: 'unit-talk:ncaab:ncaa:109', // University of California, Irvine
    UC_RIVERSIDE_NCAAB: 'unit-talk:ncaab:ncaa:111', // University of California, Riverside
    UC_SANTA_BARBARA_NCAAB: 'unit-talk:ncaab:ncaa:104', // University of California, Santa Barbara
    UC_SAN_DIEGO_NCAAB: 'unit-talk:ncaab:ncaa:112', // University of California, San Diego
    UIC_NCAAB: 'unit-talk:ncaab:ncaa:302', // University of Illinois Chicago
    UMASS_NCAAB: 'unit-talk:ncaab:ncaa:400', // University of Massachusetts, Amherst
    UMASS_LOWELL_NCAAB: 'unit-talk:ncaab:ncaa:368', // University of Massachusetts Lowell
    UMBC_NCAAB: 'unit-talk:ncaab:ncaa:391', // University of Maryland, Baltimore County
    UMKC_NCAAB: 'unit-talk:ncaab:ncaa:2707', // University of Missouri-Kansas City
    UNC_ASHEVILLE_NCAAB: 'unit-talk:ncaab:ncaa:456', // University of North Carolina Asheville
    UNC_AT_NCAAB: 'unit-talk:ncaab:ncaa:488', // North Carolina A&T State University
    UNC_GREENSBORO_NCAAB: 'unit-talk:ncaab:ncaa:459', // The University of North Carolina at Greensboro
    UNC_WILMINGTON_NCAAB: 'unit-talk:ncaab:ncaa:460', // University of North Carolina Wilmington
    UNLV_NCAAB: 'unit-talk:ncaab:ncaa:465', // University of Nevada, Las Vegas
    USC_NCAAB: 'unit-talk:ncaab:ncaa:657', // University of Southern California
    USC_UPSTATE_NCAAB: 'unit-talk:ncaab:ncaa:10411', // University of South Carolina Upstate
    UTAH_NCAAB: 'unit-talk:ncaab:ncaa:732', // University of Utah
    UTAH_STATE_NCAAB: 'unit-talk:ncaab:ncaa:731', // Utah State University
    UTAH_TECH_NCAAB: 'unit-talk:ncaab:ncaa:30095', // Utah Tech University
    UTAH_VALLEY_NCAAB: 'unit-talk:ncaab:ncaa:30024', // Utah Valley University
    UTEP_NCAAB: 'unit-talk:ncaab:ncaa:704', // University of Texas at El Paso
    UTSA_NCAAB: 'unit-talk:ncaab:ncaa:706', // University of Texas at San Antonio
    VALPARAISO_NCAAB: 'unit-talk:ncaab:ncaa:735', // Valparaiso University
    VANDERBILT_NCAAB: 'unit-talk:ncaab:ncaa:736', // Vanderbilt University
    VCU_NCAAB: 'unit-talk:ncaab:ncaa:740', // Virginia Commonwealth University
    VERMONT_NCAAB: 'unit-talk:ncaab:ncaa:738', // University of Vermont
    VILLANOVA_NCAAB: 'unit-talk:ncaab:ncaa:739', // Villanova University
    VIRGINIA_NCAAB: 'unit-talk:ncaab:ncaa:746', // University of Virginia
    VIRGINIA_TECH_NCAAB: 'unit-talk:ncaab:ncaa:742', // Virginia Polytechnic Institute and State University
    VMI_NCAAB: 'unit-talk:ncaab:ncaa:741', // Virginia Military Institute
    WAGNER_NCAAB: 'unit-talk:ncaab:ncaa:748', // Wagner College
    WAKE_FOREST_NCAAB: 'unit-talk:ncaab:ncaa:749', // Wake Forest University
    WASHINGTON_NCAAB: 'unit-talk:ncaab:ncaa:756', // University of Washington
    WASHINGTON_STATE_NCAAB: 'unit-talk:ncaab:ncaa:754', // Washington State University
    WEBER_STATE_NCAAB: 'unit-talk:ncaab:ncaa:758', // Weber State University
    WESTERN_CAROLINA_NCAAB: 'unit-talk:ncaab:ncaa:769', // Western Carolina University
    WESTERN_ILLINOIS_NCAAB: 'unit-talk:ncaab:ncaa:771', // Western Illinois University
    WESTERN_KENTUCKY_NCAAB: 'unit-talk:ncaab:ncaa:772', // Western Kentucky University
    WESTERN_MICHIGAN_NCAAB: 'unit-talk:ncaab:ncaa:774', // Western Michigan University
    WEST_FLORIDA_NCAAB: 'unit-talk:ncaab:ncaa:11740', // University of West Florida
    WEST_GEORGIA_NCAAB: 'unit-talk:ncaab:ncaa:766', // University of West Georgia
    WEST_VIRGINIA_NCAAB: 'unit-talk:ncaab:ncaa:768', // West Virginia University
    WICHITA_STATE_NCAAB: 'unit-talk:ncaab:ncaa:782', // Wichita State University
    WILLIAM_MARY_NCAAB: 'unit-talk:ncaab:ncaa:786', // William & Mary
    WINTHROP_NCAAB: 'unit-talk:ncaab:ncaa:792', // Winthrop University
    WISCONSIN_NCAAB: 'unit-talk:ncaab:ncaa:796', // University of Wisconsin-Madison
    WISCONSIN_MILWAUKEE_NCAAB: 'unit-talk:ncaab:ncaa:797', // University of Wisconsin-Milwaukee
    WOFFORD_NCAAB: 'unit-talk:ncaab:ncaa:2915', // Wofford College
    WRIGHT_STATE_NCAAB: 'unit-talk:ncaab:ncaa:810', // Wright State University
    WYOMING_NCAAB: 'unit-talk:ncaab:ncaa:811', // University of Wyoming
    XAVIER_NCAAB: 'unit-talk:ncaab:ncaa:812', // Xavier University
    YALE_NCAAB: 'unit-talk:ncaab:ncaa:813', // Yale University
    YOUNGSTOWN_STATE_NCAAB: 'unit-talk:ncaab:ncaa:817', // Youngstown State University
  },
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
