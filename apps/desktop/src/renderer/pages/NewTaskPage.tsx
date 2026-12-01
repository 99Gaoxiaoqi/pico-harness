import { useEffect } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useRuntime } from "../runtime-context.js";
import { TrustWorkspace } from "../workspace-access.js";
import { workspacePathFromSearch } from "../workspace-session.js";
import { ConversationPage } from "./ConversationPage.js";

/** Resolves the requested project before handing off to the conversation surface. */
export function NewTaskPage() {
  const { data, actions } = useRuntime();
  const location = useLocation();
  const workspacePath = workspacePathFromSearch(location.search);
  const workspace = data.workspaces.find((candidate) => candidate.path === workspacePath);

  useEffect(() => {
    if (workspacePath && workspace && data.workspacePath !== workspacePath) {
      void actions.selectWorkspace(workspacePath);
    }
    return undefined;
  }, [actions, data.workspacePath, workspace, workspacePath]);

  if (workspacePath && !workspace) {
    return <Navigate replace to="/task/new" />;
  }
  if (workspacePath && workspace && data.workspacePath === workspacePath && !data.trusted) {
    return <TrustWorkspace workspacePath={workspacePath} />;
  }
  return <ConversationPage />;
}
