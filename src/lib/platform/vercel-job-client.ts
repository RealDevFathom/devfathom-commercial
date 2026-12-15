import 'server-only';

import { VercelCore } from '@vercel/sdk/core.js';
import { deploymentsCreateDeployment } from '@vercel/sdk/funcs/deploymentsCreateDeployment.js';
import { deploymentsGetDeployment } from '@vercel/sdk/funcs/deploymentsGetDeployment.js';
import { projectsAddProjectDomain } from '@vercel/sdk/funcs/projectsAddProjectDomain.js';
import { projectsCreateProject } from '@vercel/sdk/funcs/projectsCreateProject.js';
import { projectsCreateProjectEnv } from '@vercel/sdk/funcs/projectsCreateProjectEnv.js';
import { projectsGetProject } from '@vercel/sdk/funcs/projectsGetProject.js';
import type { SDKOptions } from '@vercel/sdk/lib/config.js';
import type { RequestOptions } from '@vercel/sdk/lib/sdks.js';
import { unwrapAsync } from '@vercel/sdk/types/fp.js';

/**
 * Keep the two SDK clients independent and mirror the SDK methods' result unwrapping.
 * Importing just these operations keeps unrelated API declarations out of the type check.
 */
export function createVercelJobClient(options: SDKOptions) {
  const deployments = new VercelCore(options);
  const projects = new VercelCore(options);
  return {
    deployments: {
      async getDeployment(
        request: Parameters<typeof deploymentsGetDeployment>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(deploymentsGetDeployment(deployments, request, options));
      },
      async createDeployment(
        request: Parameters<typeof deploymentsCreateDeployment>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(deploymentsCreateDeployment(deployments, request, options));
      },
    },
    projects: {
      async getProject(
        request: Parameters<typeof projectsGetProject>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(projectsGetProject(projects, request, options));
      },
      async createProject(
        request: Parameters<typeof projectsCreateProject>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(projectsCreateProject(projects, request, options));
      },
      async createProjectEnv(
        request: Parameters<typeof projectsCreateProjectEnv>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(projectsCreateProjectEnv(projects, request, options));
      },
      async addProjectDomain(
        request: Parameters<typeof projectsAddProjectDomain>[1],
        options?: RequestOptions
      ) {
        return unwrapAsync(projectsAddProjectDomain(projects, request, options));
      },
    },
  };
}
