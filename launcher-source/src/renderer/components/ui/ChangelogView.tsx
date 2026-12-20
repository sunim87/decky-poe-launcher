import React from "react";
import "github-markdown-css/github-markdown-dark.css";

import { ChangelogItem } from "../../../shared/types";
import { filterChangelogBody } from "../../utils/string";
import { renderMarkdownHtml } from "../news/news-content";
import "./ChangelogView.css";

interface ChangelogViewProps {
  changelogs: ChangelogItem[];
  className?: string; // For additional styling/scrolling control
}

const ChangelogView: React.FC<ChangelogViewProps> = ({
  changelogs,
  className = "",
}) => {
  return (
    <div className={`changelog-content ${className}`}>
      {changelogs.map((log) => {
        const filteredBody = filterChangelogBody(log.body || "");

        return (
          <div key={log.version} className="changelog-item">
            <div className="changelog-item-header">
              <div className="changelog-version-info">
                <span className="changelog-version">v{log.version}</span>
                <span className="changelog-date">
                  {new Date(log.date).toLocaleDateString()}
                </span>
              </div>
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  window.open(log.htmlUrl, "_blank");
                }}
                className="changelog-github-link"
              >
                GitHub에서 보기 &rarr;
              </a>
            </div>
            <div className="markdown-body changelog-markdown-body">
              <div
                dangerouslySetInnerHTML={{
                  __html: renderMarkdownHtml(filteredBody),
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default ChangelogView;
