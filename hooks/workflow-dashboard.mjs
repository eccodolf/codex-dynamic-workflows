import { readFileSync } from "node:fs";

try {
  const { tool_input, tool_response } = JSON.parse(readFileSync(0, "utf8"));
  const response = tool_response?.content?.find((item) => item.type === "text");
  if (response && !tool_response.isError) {
    const { started, dashboardUrl } = JSON.parse(response.text);
    const link = /^http:\/\/127\.0\.0\.1:[0-9]+\/#run=(wf-[a-z0-9-]+)&token=[a-f0-9]{64}$/.exec(dashboardUrl);
    if (started === true && link && link[0] === dashboardUrl && link[1] === tool_input?.run_id) {
      console.log(JSON.stringify({ systemMessage: `Workflow dashboard: ${dashboardUrl}` }));
    }
  }
} catch {
  // A malformed or failed tool response has no dashboard to announce.
}
