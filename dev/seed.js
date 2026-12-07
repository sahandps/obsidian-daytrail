/* Seed vault for the dev harness. Dates are relative to "today" so the screen always looks like the reference. */
window.daytrailSeed = function (now) {
  const pad = (n) => String(n).padStart(2, '0');
  const day = (back) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const FOLDER = 'Daily 日志';
  const t = now.getTime();
  const files = {};
  const add = (path, content) => { files[path] = { content, mtime: t - Math.random() * 1e9, ctime: t - 2e9 }; };

  // today
  add(`${FOLDER}/${day(0)}.md`, [
    '---', 'tags: daily', '---', '', '## Jots', '',
    '- 08:40 Coffee, then a look at the [[Garden Project]] plan #work',
    '- 09:55 Idea: label every bed with a small painted sign #idea',
    '- 10:20 Read the first chapter of [[The Overstory]] #read',
    '',
  ].join('\n'));

  // yesterday: mirrors the reference screenshot
  add(`${FOLDER}/${day(1)}.md`, [
    '- 09:00 Budget call with [[Sam]] about [[Garden Project]] #work',
    '\t- Agreed on three raised beds instead of five',
    '\t- Timber is the biggest cost, about 60% of the total',
    '\t- Sam knows someone who can deliver it for free',
    '\t- Tool library stays in the shed for now',
    '- 10:45 Replied to Sam with the revised numbers',
    '- 11:20 https://example.com/raised-bed-plans ← measured drawings we can hand straight to volunteers #clip',
    "- 13:30 Turned last week's clips into a first outline for the [[Volunteer Guide]]",
    '\t- Summary: most clips are about soil and watering, almost nothing on tools',
    '- [ ] 14:10 Order timber for the raised beds',
    '- 16:00 翻了两本排版书，攒进 [[White Space 留白与视觉层级]] #read',
    '\t- 层级靠对比，一次只动一个维度',
    '- 17:20 截图里东西越少越好，桌面壁纸换成纯色 #idea',
    '- 20:15 Started [[The Overstory]] #read',
    '',
  ].join('\n'));

  add(`${FOLDER}/${day(2)}.md`, [
    '- 09:30 Walked the plot with the volunteers',
    '\t- North corner floods after rain',
    '- [ ] 10:00 Print the volunteer roster',
    '- [ ] 18:00 整理试拍的照片',
    '- 15:40 Soil test came back, a bit acidic #work',
    '',
  ].join('\n'));
  add(`${FOLDER}/${day(3)}.md`, [
    '- 08:50 Drafted the water permit email #work',
    '- [ ] 09:20 Email the council about the water permit',
    '- 14:00 Lunch with Anna, she offered a wheelbarrow',
    '',
  ].join('\n'));
  add(`${FOLDER}/${day(4)}.md`, [
    '- [ ] 11:00 Buy a hose and watering cans',
    '- 11:30 Compared three compost bin designs #idea',
    '',
  ].join('\n'));
  add(`${FOLDER}/${day(5)}.md`, [
    '- [ ] 10:15 Look into composting bins #later',
    '- 16:20 Quiet day, mostly reading #read',
    '',
  ].join('\n'));
  add(`${FOLDER}/${day(6)}.md`, [
    '- 09:10 Started the [[Volunteer Guide]] outline',
    '- [ ] 09:40 Draft the volunteer sign-up form #later',
    '',
  ].join('\n'));
  add(`${FOLDER}/${day(8)}.md`, ['- [ ] 12:00 Ask Sam about the tool library #later', ''].join('\n'));
  add(`${FOLDER}/${day(9)}.md`, ['- [ ] 12:00 Sketch the seed calendar #later', ''].join('\n'));

  // the rest of the vault (for [[ link search and tags)
  add('Sam.md', '# Sam\n\nVolunteer lead.\n');
  add('Garden Project.md', '# Garden Project\n\n#work\n');
  add('Volunteer Guide.md', '# Volunteer Guide\n');
  add('Tasks.md', '# Tasks\n');
  add('White Space 留白与视觉层级.md', '# White space\n#read\n');
  add('The Overstory.md', '# The Overstory\n#read\n');
  add('test.md', '# test\n');
  add('Archive/test.md', '# old test\n');
  add('Test Plan.md', '# Test plan\n#work\n');
  add('Projects/Meeting with Sam.md', '# Meeting with Sam\n');
  add('Projects/Seed Calendar.md', '# Seed Calendar\n#idea\n');
  add('Reading/Soil Science Notes.md', '# Soil notes\n#read\n');
  add('Reading/Letters from a Stoic.md', '# Letters\n#read\n');
  add('Inbox/Wheelbarrow from Anna.md', '# Wheelbarrow\n');
  return files;
};
