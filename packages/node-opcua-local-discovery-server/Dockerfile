FROM node:slim
WORKDIR /app
COPY package.json .
RUN npm init -y && npm install 
ENV HOSTNAME=%fqdn%
EXPOSE 4840/tcp
# expose mDNS bonjour port for zero conf
EXPOSE 5353/udp 
COPY ./bin/local-discovery-server.mjs .
RUN which node
# the LDS writes its PKI here: the folder must belong to the user that runs it
RUN mkdir -p /home/node/.config && chown node:node /home/node/.config
USER node
ENTRYPOINT  ["/usr/local/bin/node" , "/app/local-discovery-server.mjs"]
CMD [""]
#  docker run -it  -p 4840:4840 -v c:\temp\_config:/home/node/.config lds