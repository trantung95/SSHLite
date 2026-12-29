import { followCommand } from './followLog';

it('quotes the name for every shell', () => {
  expect(followCommand('/var/log/syslog')).toBe("tail -n 200 -F '/var/log/syslog'");
  expect(followCommand("/l/it's $(x)!\\", false, true)).toBe("sudo tail -n 200 -F '/l/it'\\''s $(x)'\\!''\\\\''");
});

it('no control character reaches the prompt', () => {
  const command = followCommand('/l/a\nrm x\u0003');
  expect(command).toBe(`sh -c 'f=$(printf "/l/a\\012rm\\040x\\003."); exec tail -n 200 -F "\${f%.}"'`);
});

it('Windows: the name is only text in the script', () => {
  const [, encoded] = /-EncodedCommand (\S+)$/.exec(followCommand("/C:/logs/it's [1].log", true, true))!;
  expect(Buffer.from(encoded, 'base64').toString('utf16le'))
    .toBe("Get-Content -LiteralPath 'C:\\logs\\it''s [1].log' -Wait -Tail 200 -Encoding UTF8");
});
