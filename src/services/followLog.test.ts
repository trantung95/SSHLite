import { followCommand } from './followLog';

it('quotes the name for every shell', () => {
  expect(followCommand('/var/log/syslog')).toBe("tail -n 200 -F '/var/log/syslog'");
  expect(followCommand("/l/it's $(x)!\\", false, true)).toBe("sudo tail -n 200 -F '/l/it'\\''s $(x)'\\!''\\\\''");
});

it('no control character reaches the prompt', () => {
  const command = followCommand('/l/a\nrm x\u0003');
  expect(command).toBe(`sh -c 'f=$(printf "/l/a\\012rm\\040x\\003."); exec tail -n 200 -F "\${f%.}"'`);
});

it('Windows: the name is only text in the script, and the line is one that every shell takes', () => {
  const command = followCommand("/C:/logs/it's [1].log", true, true);
  expect(command).toMatch(/^powershell\.exe [-\w ]+ -EncodedCommand [\w+/=]+$/);
  expect(command.length).toBeLessThan(8000);
  const script = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
  expect(script).toMatch(/^\$path='C:\\logs\\it''s \[1\]\.log';\$lines=200\n/);
  // Loggers must be able to write, rename and delete the file while it is shown
  expect(script).toContain("[IO.File]::Open($path,'Open','Read','ReadWrite,Delete')");
});
