# One recipe for every distribution of the lab, see docker-compose.roadmap.yml
ARG BASE=alpine:3.22
FROM ${BASE}
ARG FLAVOR=full
COPY setup.sh start.sh /opt/
RUN FLAVOR=${FLAVOR} sh /opt/setup.sh
EXPOSE 22 8080
CMD ["sh", "/opt/start.sh"]
